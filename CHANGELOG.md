# Changelog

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
