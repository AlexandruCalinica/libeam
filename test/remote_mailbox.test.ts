// test/remote_mailbox.test.ts
//
// Inbound remote calls and casts go through the target actor's mailbox, exactly
// like local sends: one handler at a time, in arrival order, whichever node the
// message came from. Uses two real ActorSystems over ZeroMQ on localhost.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as net from "net";
import {
  Actor,
  ActorId,
  ActorRef,
  ActorSystem,
  Cluster,
  LocalRegistry,
  ZeroMQTransport,
  createActor,
} from "../src";

async function findAvailableTcpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", (err) => {
      server.close();
      reject(err);
    });
    server.listen(0, () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

class MockCluster implements Cluster {
  private members: string[];
  constructor(public readonly nodeId: string) {
    this.members = [nodeId];
  }
  addMember(nodeId: string): void {
    if (!this.members.includes(nodeId)) this.members.push(nodeId);
  }
  getMembers(): string[] {
    return [...this.members];
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A promise the test resolves to let a "gated" handler finish.
let releaseGate: () => void = () => {};
let gate: Promise<void> = Promise.resolve();
function closeGate(): void {
  gate = new Promise<void>((r) => (releaseGate = r));
}

/** Records the order in which its handlers start and finish. */
class RecorderActor extends Actor {
  log: string[] = [];

  async handleCall(message: any): Promise<any> {
    switch (message.type) {
      case "hold":
        this.log.push(`${message.tag}:start`);
        await sleep(message.ms);
        this.log.push(`${message.tag}:end`);
        return message.tag;
      case "gated":
        this.log.push(`${message.tag}:start`);
        await gate;
        this.log.push(`${message.tag}:end`);
        return message.tag;
      case "record":
        this.log.push(message.tag);
        return message.tag;
      case "log":
        return this.log;
    }
  }

  handleCast(message: any): void {
    if (message.type === "record") this.log.push(message.tag);
    if (message.type === "boom") throw new Error("remote cast boom");
  }
}

// Cross-node references for the cycle test, set by the test before use.
const cycleRefs: { a?: ActorRef; b?: ActorRef } = {};

/** Node 1 side of the cycle: calls B, whose handler calls back into A. */
class CycleA extends Actor {
  log: string[] = [];

  async handleCall(message: any): Promise<any> {
    if (message.type === "cycle") {
      this.log.push("cycle:start");
      const inner = await cycleRefs.b!.call({ type: "callback" }, 2000);
      this.log.push("cycle:end");
      return inner;
    }
    if (message.type === "ping") {
      this.log.push("ping");
      return "pong";
    }
    if (message.type === "log") return this.log;
  }
}

/** Node 2 side of the cycle: calls back into A with a short timeout. */
class CycleB extends Actor {
  async handleCall(message: any): Promise<any> {
    if (message.type === "callback") {
      try {
        return { reply: await cycleRefs.a!.call({ type: "ping" }, 300) };
      } catch (err) {
        return { failed: (err as Error).name };
      }
    }
  }
}

/** Stashes calls until it receives "open", then replays them. */
class GateActor extends Actor {
  open = false;

  handleCall(message: any): any {
    if (message.type === "work") {
      if (!this.open) {
        this.stash();
        return;
      }
      return `done:${message.value}`;
    }
  }

  handleCast(message: any): void {
    if (message.type === "open") {
      this.open = true;
      this.unstashAll();
    }
  }
}

describe("Inbound remote messages use the actor mailbox", () => {
  let transport1: ZeroMQTransport;
  let transport2: ZeroMQTransport;
  let node1: ActorSystem;
  let node2: ActorSystem;

  beforeEach(async () => {
    const [rpc1, pub1, rpc2, pub2] = [
      await findAvailableTcpPort(),
      await findAvailableTcpPort(),
      await findAvailableTcpPort(),
      await findAvailableTcpPort(),
    ];
    transport1 = new ZeroMQTransport({
      nodeId: "node1",
      rpcPort: rpc1,
      pubPort: pub1,
      bindAddress: "127.0.0.1",
    });
    transport2 = new ZeroMQTransport({
      nodeId: "node2",
      rpcPort: rpc2,
      pubPort: pub2,
      bindAddress: "127.0.0.1",
    });
    await transport1.connect();
    await transport2.connect();
    transport1.updatePeers([["node2", `tcp://127.0.0.1:${rpc2}`]]);
    transport2.updatePeers([["node1", `tcp://127.0.0.1:${rpc1}`]]);

    const cluster1 = new MockCluster("node1");
    const cluster2 = new MockCluster("node2");
    cluster1.addMember("node2");
    cluster2.addMember("node1");

    node1 = new ActorSystem(cluster1, transport1, new LocalRegistry());
    node2 = new ActorSystem(cluster2, transport2, new LocalRegistry());
    await node1.start();
    await node2.start();
  });

  afterEach(async () => {
    await node1.shutdown().catch(() => {});
    await node2.shutdown().catch(() => {});
    await transport1.disconnect();
    await transport2.disconnect();
    cycleRefs.a = undefined;
    cycleRefs.b = undefined;
  });

  /** A ref, held by `from`, to an actor spawned on `owner`. */
  function remoteRef(from: ActorSystem, owner: string, ref: ActorRef): ActorRef {
    return from.getRef(new ActorId(owner, ref.id.id));
  }

  it("runs two concurrent remote calls one after the other", async () => {
    const local = node1.spawn(RecorderActor);
    const remote = remoteRef(node2, "node1", local);

    const results = await Promise.all([
      remote.call({ type: "hold", tag: "a", ms: 100 }),
      remote.call({ type: "hold", tag: "b", ms: 100 }),
    ]);

    expect(results).toEqual(["a", "b"]);
    expect(await local.call({ type: "log" })).toEqual([
      "a:start",
      "a:end",
      "b:start",
      "b:end",
    ]);
  });

  it("queues a remote call that arrives while a handler is awaiting", async () => {
    const local = node1.spawn(RecorderActor);
    const remote = remoteRef(node2, "node1", local);

    const held = local.call({ type: "hold", tag: "hold", ms: 300 });
    await sleep(50);
    const ping = remote.call({ type: "record", tag: "ping" });

    expect(await Promise.all([held, ping])).toEqual(["hold", "ping"]);
    expect(await local.call({ type: "log" })).toEqual([
      "hold:start",
      "hold:end",
      "ping",
    ]);
  });

  it("does not re-enter a handler through a cross-node call cycle", async () => {
    // BEAM-like behaviour: while A's handler awaits B, A's mailbox is blocked,
    // so B's callback into A waits and times out on B's side. The callback is
    // not dropped: it stays queued and runs after A's handler finishes.
    const a = node1.spawn(CycleA);
    const b = node2.spawn(CycleB);
    cycleRefs.a = remoteRef(node2, "node1", a);
    cycleRefs.b = remoteRef(node1, "node2", b);

    const result = await a.call({ type: "cycle" }, 5000);
    expect(result).toEqual({ failed: "TimeoutError" });

    await vi.waitFor(async () => {
      expect(await a.call({ type: "log" })).toEqual([
        "cycle:start",
        "cycle:end",
        "ping",
      ]);
    });
  });

  it("keeps remote casts and calls in order with local casts and calls", async () => {
    const local = node1.spawn(RecorderActor);
    const remote = remoteRef(node2, "node1", local);

    closeGate();
    const held = local.call({ type: "gated", tag: "hold" }, 10000);
    remote.cast({ type: "record", tag: "r1" });
    remote.cast({ type: "record", tag: "r2" });
    const r3 = remote.call({ type: "record", tag: "r3" }, 10000);
    remote.cast({ type: "record", tag: "r4" });
    // Wait until the remote messages have arrived and queued behind the held
    // handler, then send local ones; release the handler once all are queued.
    await vi.waitFor(
      () => expect(node1.getPendingMessages(local.id.id)).toHaveLength(4),
      { timeout: 5000 },
    );
    local.cast({ type: "record", tag: "l5" });
    const l6 = local.call({ type: "record", tag: "l6" }, 10000);
    expect(node1.getPendingMessages(local.id.id)).toHaveLength(6);
    releaseGate();

    await Promise.all([held, r3, l6]);
    expect(await local.call({ type: "log" })).toEqual([
      "hold:start",
      "hold:end",
      "r1",
      "r2",
      "r3",
      "r4",
      "l5",
      "l6",
    ]);
  });

  it("routes a crashing remote cast to the supervisor", async () => {
    const local = node1.spawn(RecorderActor);
    const remote = remoteRef(node2, "node1", local);
    const handleCrash = vi.spyOn((node1 as any).supervisor, "handleCrash");

    remote.cast({ type: "boom" });

    await vi.waitFor(() => expect(handleCrash).toHaveBeenCalledTimes(1));
    const [ref, err] = handleCrash.mock.calls[0] as [ActorRef, Error];
    expect(ref.id.id).toBe(local.id.id);
    expect(err.message).toBe("remote cast boom");
  });

  it("awaits async cast handlers of a functional actor for remote casts", async () => {
    const stats = { active: 0, maxActive: 0, log: [] as string[] };
    const Worker = createActor((ctx, self) =>
      self.onCast("work", async (tag: string) => {
        stats.active++;
        stats.maxActive = Math.max(stats.maxActive, stats.active);
        stats.log.push(`${tag}:start`);
        await new Promise((r) => setTimeout(r, 20));
        stats.log.push(`${tag}:end`);
        stats.active--;
      }),
    );
    const local = node1.spawn(Worker);
    const remote = remoteRef(node2, "node1", local);

    for (const tag of ["r1", "r2", "r3"]) {
      remote.cast({ method: "work", args: [tag] });
    }

    await vi.waitFor(() => expect(stats.log).toHaveLength(6), { timeout: 3000 });
    expect(stats.maxActive).toBe(1);
    expect(stats.log).toEqual(["r1:start", "r1:end", "r2:start", "r2:end", "r3:start", "r3:end"]);
  });

  it("replies to a stashed remote call once it is unstashed", async () => {
    const gate = node1.spawn(GateActor);
    const remote = remoteRef(node2, "node1", gate);

    const reply = remote.call({ type: "work", value: 1 }, 2000);
    await sleep(50);
    gate.cast({ type: "open" });

    expect(await reply).toBe("done:1");
  });

  it("rejects a remote call to an unknown actor", async () => {
    const missing = node2.getRef(new ActorId("node1", "no-such-actor"));
    await expect(missing.call({ type: "log" }, 1000)).rejects.toThrow(
      /not found/i,
    );
  });
});

describe("Local mailbox serialization", () => {
  it("queues a local call sent while a just-spawned actor's fast-path call awaits", async () => {
    // Regression: spawn schedules a mailbox pass; when it ran during an
    // in-flight fast-path call it cleared the scheduling lock, and the next
    // queued message started a second, concurrent processMailbox.
    const transport = new ZeroMQTransport({
      nodeId: "solo",
      rpcPort: await findAvailableTcpPort(),
      pubPort: await findAvailableTcpPort(),
      bindAddress: "127.0.0.1",
    });
    await transport.connect();
    const system = new ActorSystem(
      new MockCluster("solo"),
      transport,
      new LocalRegistry(),
    );
    await system.start();
    try {
      const actor = system.spawn(RecorderActor);
      const held = actor.call({ type: "hold", tag: "hold", ms: 150 });
      await sleep(20);
      const ping = actor.call({ type: "record", tag: "ping" });
      await Promise.all([held, ping]);
      expect(await actor.call({ type: "log" })).toEqual([
        "hold:start",
        "hold:end",
        "ping",
      ]);
    } finally {
      await system.shutdown().catch(() => {});
      await transport.disconnect();
    }
  });
});
