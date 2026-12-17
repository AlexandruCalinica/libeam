# Changelog

## 0.5.6

### Fixes

- **No more "Socket is closed" unhandled rejections after shutdown.**
  - The cause: after a peer joined or restarted, process groups and the
    registry resend their state after 500 ms and 2 s. `shutdown()` never
    stopped process groups, and stopped the registry only after closing the
    transport. When a system shut down inside that window, a pending resend
    published on the closed transport, and the rejected publish was never
    caught.
  - `shutdown()` now stops process groups and the registry before the
    transport.
  - Once stopped, both ignore membership changes and send nothing more.
  - Their fire-and-forget publishes now catch failures instead of leaving
    unhandled rejections.

## 0.5.5

### Fixes

- **`ports: { rpc, pub, gossip }` works when `pub` is not `rpc + 1`.** Each
  node now announces its PUB address through gossip (a new optional
  `pubAddress` on `PeerState`). `ZeroMQTransport` uses the announced address.
  Before this release it always assumed the peer's RPC port + 1, so with any
  other `pub` port, names and process groups silently never reached other
  nodes. `Transport.updatePeers()` tuples take the PUB address as an optional
  third element.
- **The registry forgets departed nodes after 5 minutes**
  (`DEPARTED_NODE_TTL_MS`). 0.5.4 blocked relayed names of a node that left
  until the node joined or restarted again. With node ids that are never
  reused, that list only grew.

### Compatibility

- Nodes on 0.5.4 or older don't announce a PUB address. For them, peers still
  assume the RPC port + 1, so mixed clusters work as before as long as those
  nodes keep `pub` at `rpc + 1`. Older nodes keep the new field when they relay
  gossip, but ignore it themselves: they still reach a 0.5.5 node's PUB socket
  at its RPC port + 1.

## 0.5.4

### Fixes

- **Clusters of three or more nodes now share names and process groups.**
  Before this release, nodes that joined after the first two never received
  other nodes' registered names or group members, so `getActorByName` returned
  `null` for remote names. Two-node clusters were not affected.
  - `createSystem` called `transport.updatePeers()` with only the joining peer
    on each `member_join`. `ZeroMQTransport.updatePeers()` treats its argument
    as the complete peer list, so it dropped every other peer, and the next
    full update connected the SUB socket to the same endpoint a second time.
    With zeromq 6.5.0, that second connect left the SUB socket receiving
    nothing from any peer: the receive loop stayed alive but got no messages.
    (A minimal standalone zeromq script did not reproduce this, so the exact
    mechanism inside zeromq is not isolated. Connecting each endpoint once
    fixes it.)
  - `createSystem` now passes every live peer on join, restart and leave.
  - `ZeroMQTransport.updatePeers()` connects each peer's PUB endpoint once.
    For a peer that is removed, it disconnects only that peer's endpoint and
    keeps the topic subscriptions (it used to call `unsubscribe()` with no
    topic and leave the endpoint connected). A peer whose address changed is
    reconnected.
- **Process groups re-send their members after 500 ms and 2 s when a node
  joins,** as the registry already did. The first publishes on a new PUB/SUB
  connection can be lost, so members could stay missing on the new node.
- **A node's names stay gone after it leaves.** The registry's anti-entropy
  re-sends every name it knows, including other nodes' names. A node that had
  not yet seen the leave could re-send the departed node's names to nodes
  that had already dropped them. The registry now ignores registrations owned
  by a node that left, until that node joins or restarts again.

### Known issues

- `ZeroMQTransport` still derives a peer's PUB address as its RPC port + 1.
  With `ports: { rpc, pub }` where `pub` is not `rpc + 1`, names and process
  groups do not reach other nodes. Use the single `port` option, or set
  `pub` to `rpc + 1`.

## 0.5.3

### Fixes

- **Names and process groups are correct after a quick node restart.** When a
  node crashed and came back before the gossip failure timeout, the other nodes
  only saw a new gossip generation: no leave, no join. Before this release:
  - they kept the old incarnation's names and group members, so calls by name
    and group broadcasts went to actors that no longer existed;
  - the restarted node's re-registration of a name was often ignored, because
    its registry clock starts again from zero and looked older than the stale
    entry;
  - the restarted node never received the names and group members the other
    nodes already had.

  Now, on `member_restart`:
  - the registry drops names the node registered before its restart (names it
    has already registered again are kept) and re-sends its own names;
  - process groups drop the node's old members, re-send their own, and ask the
    restarted node to re-send its members;
  - a newer registration of a name from the node that owns it wins, whatever
    the registry clock says.

  Re-sends are repeated after 500 ms and 2 s, as when a node joins, because the
  first publishes on a new PUB/SUB connection can be lost.

### Compatibility

- Process groups publish a new `{ type: "sync", nodeId }` message on
  `pg:updates`. Nodes on older versions ignore it. In a mixed cluster, when a
  node on 0.5.2 or older restarts, a 0.5.3 node drops that node's old members
  but gets no answer to its sync request. Group members the restarted node
  published before the 0.5.3 node noticed the restart stay missing until the
  restarted node republishes them, for example when it sees a node join.

## 0.5.2

### Fixes

- **A clean `system.shutdown()` now runs the same cleanup as `stop()`.** Before
  this release, shutdown called `terminate()` on each actor directly and skipped
  the rest of the stop path. Now root actors are stopped through `stop()`, so:
  - watchers and linked actors, on this node and on other nodes, receive `down`
    and an exit signal with reason `{ type: "normal" }` right away, instead of
    after the gossip failure timeout (or never, without a cluster leave). Other
    nodes no longer keep stale watch and link entries;
  - `sendAfter` / `sendInterval` timers and idle timeouts are cancelled. A
    leftover `sendInterval` used to keep the Node.js process alive after
    shutdown;
  - children are stopped before their parents, and remote children are stopped
    on their nodes.
- **Shutdown stays bounded by `timeout`.** Remote-child stop requests use the
  time left before the deadline. Any actor that has not stopped by then (for
  example, its `terminate()` hangs) is force-cleaned: its timers are cancelled
  and its watchers and links notified before it is removed.
- **ZeroMQ: pending sends get up to 500 ms to flush on disconnect.**
  `disconnect()` first waits (at most 500 ms) for sends that have not yet been
  handed to a socket, such as the `down` and exit messages sent during
  shutdown, and outgoing dealer sockets now close with a 500 ms linger instead
  of 0. Disconnect can therefore take up to about that long when a peer is
  unreachable. Bound sockets still close with linger 0, so ports are released
  immediately.

### Behavior change

- Local watchers now also receive `down` (reason `normal`) for actors stopped
  during shutdown, if they are still running when the notification arrives.

## 0.5.1

### Fixes

- **Node failures detected by gossip now notify watchers, links and remote
  children.** Before this release, only the heartbeat detector was wired to the
  actor system's node-failure handling. When the gossip failure timeout noticed
  a dead node first, its `member_leave` event also removed the node from
  heartbeat tracking, so the failure was silently lost: watchers never got
  `down`, linked actors never got an exit signal, and remote children were never
  handled. Now a heartbeat failure, a gossip failure timeout, or a node restart
  with a new generation all reach the same handling, with reason
  `{ type: "killed" }` as before.
- **Each outage is handled once.** When several detectors report the same node,
  watchers get one `down` per watch and remote children are handled once. The
  node counts as alive again when the cluster reports it alive (it rejoins, its
  gossip heartbeat advances, or it restarts), so a later failure is handled
  again. This includes recovery from a heartbeat false positive.
- **Graceful leave closes remote watches and links.** Before this release, when
  a node shut down cleanly (`system.shutdown()`, which stops its actors and then
  leaves the cluster), watchers and linked actors on other nodes were never
  notified, and their watches and links stayed open. Now, once the other nodes
  remove the leaving node from membership (after the gossip failure timeout),
  its remaining watches are closed with `down` and its links with an exit
  signal, both with reason `{ type: "normal" }`. Because the reason is `normal`,
  linked actors that don't trap exits are not crashed. Remote children are not
  treated as crashed on a graceful leave.
- **Quick restarts count as node loss.** A node that restarts quickly (it
  reappears with a new generation before the gossip failure timeout) is now
  treated as the loss of its previous incarnation. The heartbeat tracks the new
  incarnation, and the transport picks up its address.

### Additions

- `DistributedCluster` `member_leave` events have a second argument
  (`MemberLeaveInfo`):
  - `reason`: `"left"` or `"failed"`;
  - `generation`;
  - `removed`: `false` when a node announces it is leaving, `true` once it is
    removed from membership.

  Existing listeners that take only the node id are unaffected.
- New `DistributedCluster` events:
  - `member_restart(nodeId, { generation, previousGeneration })`
    (`MemberRestartInfo`);
  - `member_update(nodeId)`.

## 0.5.0

### Behaviour changes

- **Async cast handlers of functional actors are now awaited.** `createActor`
  discarded the promise returned by an async `onCast` handler, so the mailbox
  moved on while the handler was still running: several casts to one actor ran
  concurrently, a call sent after a cast could run before the cast finished, and
  a rejected handler became an unhandled rejection. Now `onCast` handlers run one
  at a time, in order, like calls and like class actors' async `handleCast`, and a
  rejection is reported to the supervisor (restart under the default strategy),
  exactly like a synchronous throw. This applies to local casts, remote casts
  and timer messages (`sendAfter`/`sendInterval`). Code that relied on cast
  handlers overlapping should start the background work without returning its
  promise (for example `void doWork()`).

### Fixes

- The internal `_syncLocalCast` fast path (used by GenStage) no longer reports
  "not processed" after an async handler has already started, which made the
  caller send the message again and run the handler twice. It now keeps the
  actor locked until the handler settles, routes a rejection to the supervisor,
  and then resumes the mailbox. It also no longer runs a message ahead of
  messages already waiting in the mailbox.

## 0.4.0

### Behaviour changes

- **Inbound remote calls and casts now go through the actor's mailbox.** Before,
  a call or cast from another node invoked the actor's handler directly, even
  while one of its handlers was suspended on `await`: concurrent remote calls
  interleaved, and call cycles across nodes re-entered a suspended handler. Now
  remote messages are queued and processed one at a time, in order, together
  with local messages, with the same stashing, idle-timeout, paused-mailbox
  (migration), mailbox-bound/overflow and telemetry behaviour.
- **Cross-node call cycles now time out instead of re-entering.** If A calls B
  and B's handler calls back into A, the inner call waits for A's handler and
  times out on B's side (Erlang/OTP semantics). The queued callback still runs
  after A's handler returns. Use a `cast` to break such cycles.
- A crash in a remote cast handler is reported to the supervisor through the
  normal mailbox path, as for local casts.

### Fixes

- Fixed a race where an actor could run two handlers at once on a single node:
  `spawn` schedules a mailbox pass, and if that pass ran while a fast-path call
  was awaiting, it cleared the scheduling lock so the next queued message started
  a second, concurrent mailbox loop. A mailbox pass now never starts while a
  handler for the actor is in progress.

### Protocol

- Remote call requests now carry the caller's `timeout`. The receiving node uses
  it to bound how long the call waits in the mailbox. Its timer starts only when
  the request arrives, so the caller's own timeout always fires first and owns
  the error. Requests from older nodes without the field use
  `defaultCallTimeout`. System RPC types (heartbeat, watch, link, child, migrate)
  are unchanged and still handled immediately.
