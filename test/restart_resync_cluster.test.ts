// test/restart_resync_cluster.test.ts
//
// Two real nodes (createSystem: ZeroMQ + UDP gossip). Node "b" crashes (no
// leave, no unregister) and restarts on the same ports before the gossip
// failure timeout, so the survivor only sees a new generation. Afterwards
// names and process groups must reflect the new incarnation on both sides.

import { describe, it, expect, afterEach, vi } from "vitest";
import { Actor, createSystem, System } from "../src";
import { freePortRange, isFreeTcp, isFreeUdp } from "./fixtures/ports";

class Svc extends Actor {
  handleCall(): string {
    return this.self.id.id;
  }
}

const GOSSIP = {
  gossipIntervalMs: 100,
  cleanupIntervalMs: 200,
  failureTimeoutMs: 30_000, // the restart must be "quick"
  gossipFanout: 3,
  seedNodes: [],
};

// Uses the single-port form (rpc = port, pub = port + 1, gossip = port + 2):
// ZeroMQTransport derives a peer's PUB address as its RPC port + 1.
async function startNode(nodeId: string, port: number, seeds: string[]): Promise<System> {
  return createSystem({
    type: "distributed",
    nodeId,
    port,
    bindAddress: "127.0.0.1",
    seedNodes: seeds,
    gossip: GOSSIP,
  });
}

/** Like SIGKILL: no leave, no unregister, no group leave. */
async function crash(node: System): Promise<void> {
  const impl = node as any;
  await impl.system.heartbeatManager.stop();
  await impl.cluster.stop(); // stops gossip without broadcasting "leaving"
  await impl.registrySync?.disconnect(); // in-memory state of the dead process
  await impl.system.processGroups?.disconnect();
  await impl.transport.disconnect();
}

describe("names and process groups after a quick node restart", () => {
  const running: System[] = [];

  afterEach(async () => {
    for (const node of running.reverse()) await node.shutdown().catch(() => {});
    running.length = 0;
  });

  it("resolves the new incarnation and drops the old one on both nodes", async () => {
    const aPort = await freePortRange();
    const bPort = await freePortRange([aPort]);
    const seeds = [`127.0.0.1:${aPort + 2}`];

    const a = await startNode("a", aPort, []);
    running.push(a);
    const b1 = await startNode("b", bPort, seeds);
    a.register(Svc);
    b1.register(Svc);

    const aSvc = a.spawn(Svc, { name: "a-svc" });
    a.joinGroup("a-group", aSvc);
    const oldSvc = b1.spawn(Svc, { name: "svc" });
    b1.spawn(Svc, { name: "only-old" });
    b1.joinGroup("g", oldSvc);

    await vi.waitFor(
      async () => {
        expect((await a.getActorByName("svc"))?.id.id).toBe(oldSvc.id.id);
        expect(await a.getActorByName("only-old")).not.toBeNull();
        expect(a.getGroup("g").map((r) => r.id.id)).toEqual([oldSvc.id.id]);
      },
      { timeout: 8000, interval: 100 },
    );

    await crash(b1);
    // ZeroMQ releases bound ports asynchronously after close(). A real
    // restarted process starts after the old one is gone, so wait for that.
    await vi.waitFor(
      async () => {
        expect(await isFreeTcp(bPort)).toBe(true);
        expect(await isFreeTcp(bPort + 1)).toBe(true);
        expect(await isFreeUdp(bPort + 2)).toBe(true);
      },
      { timeout: 5000, interval: 50 },
    );
    const b2 = await startNode("b", bPort, seeds);
    running.push(b2);
    b2.register(Svc);
    const newSvc = b2.spawn(Svc, { name: "svc" });
    b2.joinGroup("g", newSvc);

    await vi.waitFor(
      async () => {
        // Survivor: the old incarnation is gone, the new one is resolvable.
        expect((await a.getActorByName("svc"))?.id.id).toBe(newSvc.id.id);
        expect(await a.getActorByName("only-old")).toBeNull();
        expect(a.getGroup("g").map((r) => r.id.id)).toEqual([newSvc.id.id]);
        // New incarnation: it learned the survivor's existing state.
        expect((await b2.getActorByName("a-svc"))?.id.id).toBe(aSvc.id.id);
        expect(b2.getGroup("a-group").map((r) => r.id.id)).toEqual([aSvc.id.id]);
      },
      { timeout: 10_000, interval: 100 },
    );
    // The survivor's call by name reaches the new actor.
    const ref = await a.getActorByName("svc");
    expect(await ref!.call("whoami")).toBe(newSvc.id.id);
  }, 30_000);
});
