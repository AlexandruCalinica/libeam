# Changelog

## 0.5.1

### Fixes

- **Node failures detected by gossip now notify watchers, links and remote
  children.** Only the heartbeat detector was wired to the actor system's
  node-failure handling. When the gossip failure timeout noticed a dead node
  first, its `member_leave` also removed the node from heartbeat tracking, so
  the failure was silently lost: watchers never got `down`, linked actors never
  got an exit signal, and remote children were never restarted. Now every
  detection reaches the same handling: a heartbeat failure, a gossip timeout,
  a graceful leave, or a node restart with a new generation.
- **Each outage is handled once.** If several detectors report the same node,
  watchers get one `down` per watch and remote children are restarted once. A
  node that rejoins or restarts is considered alive again, so a later failure is
  handled again.
- A node that **leaves gracefully** (`cluster.leave()`) now also triggers
  `down` for watches on its actors that are still open. Normally its actors are
  stopped first (`system.shutdown()`), which already sends `down` with the real
  reason, so this only covers watches nothing else would close.
- A node that **restarts quickly** (it reappears with a new generation before
  the gossip failure timeout) now counts as the loss of its previous
  incarnation. The heartbeat starts tracking it again, and the transport picks
  up its address.

Node loss is still reported with reason `{ type: "killed" }`, as before.

### Additions

- `DistributedCluster` `member_leave` events carry a second argument
  `{ reason: "left" | "failed", generation }` (`MemberLeaveInfo`), and a new
  `member_restart(nodeId, { generation, previousGeneration })` event
  (`MemberRestartInfo`) is emitted. Existing listeners that take only the node id
  are unaffected.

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
