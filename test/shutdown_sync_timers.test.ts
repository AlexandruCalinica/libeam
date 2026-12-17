// test/shutdown_sync_timers.test.ts
//
// After a peer joins or restarts, RegistrySync and ProcessGroupManager resend
// their state after 500 ms and 2 s. If the system shuts down in between, the
// pending resends must not publish on the closed transport, and a failed
// fire-and-forget publish must not become an unhandled rejection.

import { describe, it, expect, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { Cluster } from "../src/cluster";
import { RegistrySync } from "../src/registry_sync";
import { ProcessGroupManager } from "../src/process_group";
import { Transport } from "../src/transport";
import { Actor, createSystem, System } from "../src";
import { freePortRanges, isFreeRange } from "./fixtures/ports";

class EventCluster extends EventEmitter implements Cluster {
  constructor(public readonly nodeId: string) {
    super();
  }
  getMembers(): string[] {
    return [this.nodeId];
  }
}

/** A transport whose publish rejects once closed, like ZeroMQTransport. */
function closableTransport() {
  const state = { closed: false, publishes: 0 };
  const transport = {
    subscribe: async () => ({ unsubscribe: async () => {} }),
    publish: async () => {
      state.publishes++;
      if (state.closed) throw new Error("Socket is closed");
    },
    updatePeers: () => {},
  } as unknown as Transport;
  return { transport, state };
}

/** Collects unhandled rejections for the duration of a test. */
function trackUnhandled() {
  const seen: unknown[] = [];
  const handler = (reason: unknown) => seen.push(reason);
  process.on("unhandledRejection", handler);
  return { seen, stop: () => process.off("unhandledRejection", handler) };
}

const flush = () => new Promise((r) => setImmediate(r));

describe("sync managers after disconnect", () => {
  afterEach(() => vi.useRealTimers());

  it("process groups: no resend after disconnect, and no unhandled rejection", async () => {
    vi.useFakeTimers();
    const { transport, state } = closableTransport();
    const cluster = new EventCluster("A");
    const groups = new ProcessGroupManager("A", transport, cluster);
    await groups.connect();
    groups.join("g", { nodeId: "A", actorId: "a-1" });
    cluster.emit("member_restart", "B");
    const afterRestart = state.publishes;

    await groups.disconnect();
    state.closed = true;
    vi.advanceTimersByTime(3000);
    cluster.emit("member_join", "C");
    expect(state.publishes).toBe(afterRestart);
  });

  it("registry: no resend after disconnect", async () => {
    vi.useFakeTimers();
    const { transport, state } = closableTransport();
    const cluster = new EventCluster("A");
    const registry = new RegistrySync("A", transport, cluster);
    await registry.connect();
    await registry.register("svc", "A", "a-1");
    cluster.emit("member_join", "B");
    const afterJoin = state.publishes;

    await registry.disconnect();
    state.closed = true;
    vi.advanceTimersByTime(3000);
    cluster.emit("member_restart", "C");
    expect(state.publishes).toBe(afterJoin);
  });

  it("a publish that fails on a closed transport is not an unhandled rejection", async () => {
    const unhandled = trackUnhandled();
    try {
      const { transport, state } = closableTransport();
      const cluster = new EventCluster("A");
      const groups = new ProcessGroupManager("A", transport, cluster);
      const registry = new RegistrySync("A", transport, cluster);
      await groups.connect();
      await registry.connect();
      state.closed = true; // transport closed, managers not yet disconnected
      groups.join("g", { nodeId: "A", actorId: "a-1" });
      await registry.register("svc", "A", "a-1");
      cluster.emit("member_restart", "B");
      await flush();
      await flush();
      expect(state.publishes).toBeGreaterThan(0);
      expect(unhandled.seen).toEqual([]);
      await groups.disconnect();
      await registry.disconnect();
    } finally {
      unhandled.stop();
    }
  });
});

class Svc extends Actor {
  handleCall(): string {
    return this.self.id.id;
  }
}

const GOSSIP = {
  gossipIntervalMs: 100,
  cleanupIntervalMs: 200,
  failureTimeoutMs: 30_000,
  gossipFanout: 3,
  seedNodes: [],
};

describe("shutdown right after a peer restart (three real nodes)", () => {
  it("leaves no unhandled rejection from pending resyncs", async () => {
    const unhandled = trackUnhandled();
    const running: System[] = [];
    try {
      const [hubPort, aPort, bPort] = await freePortRanges(3);
      const seeds = [`127.0.0.1:${hubPort + 2}`];
      const start = async (nodeId: string, port: number, s: string[]) => {
        const node = await createSystem({
          type: "distributed",
          nodeId,
          port,
          bindAddress: "127.0.0.1",
          seedNodes: s,
          gossip: GOSSIP,
        });
        node.register(Svc);
        return node;
      };
      const hub = await start("hub", hubPort, []);
      running.push(hub);
      const a = await start("a", aPort, seeds);
      running.push(a);
      const b1 = await start("b", bPort, seeds);
      for (const node of [hub, a]) node.joinGroup("g", node.spawn(Svc));
      b1.joinGroup("g", b1.spawn(Svc));

      await vi.waitFor(() => {
        for (const node of [hub, a, b1]) expect(node.getGroup("g")).toHaveLength(3);
      }, { timeout: 10_000, interval: 100 });

      // Crash b (no leave), restart it under the same id: a new generation.
      const impl = b1 as any;
      await impl.system.heartbeatManager.stop();
      await impl.cluster.stop();
      await impl.registrySync?.disconnect();
      await impl.processGroups?.disconnect();
      await impl.transport.disconnect();
      await vi.waitFor(async () => expect(await isFreeRange(bPort)).toBe(true), {
        timeout: 5000,
        interval: 50,
      });
      const b2 = await start("b", bPort, seeds);
      running.push(b2);
      b2.joinGroup("g", b2.spawn(Svc));

      // Wait until the survivors saw the restart (they then resync after
      // 500 ms and 2 s), then shut everything down inside that window.
      await vi.waitFor(() => {
        for (const node of [hub, a]) {
          const peer = (node.cluster as any).getPeerState("b");
          expect(peer?.generation).toBe((b2.cluster as any).getPeerState("b")?.generation);
        }
      }, { timeout: 10_000, interval: 20 });
      await Promise.all(running.map((n) => n.shutdown()));
      running.length = 0;

      // Outlast the 2 s resync timers.
      await new Promise((r) => setTimeout(r, 2500));
      expect(unhandled.seen).toEqual([]);
    } finally {
      for (const node of running) await node.shutdown().catch(() => {});
      unhandled.stop();
    }
  }, 40_000);
});
