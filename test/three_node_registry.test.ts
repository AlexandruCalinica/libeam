// test/three_node_registry.test.ts
//
// Three and four real nodes (createSystem: ZeroMQ + UDP gossip). With two
// nodes, a node never has a second peer to lose; these cover the multi-peer
// paths: every join must keep the transport connected to every other peer.

import { describe, it, expect, afterEach, vi } from "vitest";
import { Actor, createSystem, System } from "../src";
import { freePortRanges, isFreeRange } from "./fixtures/ports";

class Svc extends Actor {
  handleCall(): string {
    return this.self.id.id;
  }
}

const GOSSIP = {
  gossipIntervalMs: 100,
  cleanupIntervalMs: 200,
  failureTimeoutMs: 10_000,
  gossipFanout: 3,
  seedNodes: [],
};

async function startNode(nodeId: string, port: number, seeds: string[]): Promise<System> {
  const node = await createSystem({
    type: "distributed",
    nodeId,
    port,
    bindAddress: "127.0.0.1",
    seedNodes: seeds,
    gossip: GOSSIP,
  });
  node.register(Svc);
  return node;
}

/** The actor id `node` resolves `name` to, or null. */
async function resolve(node: System, name: string): Promise<string | null> {
  return (await node.getActorByName(name))?.id.id ?? null;
}

const WAIT = { timeout: 10_000, interval: 100 };

describe("registry and process groups with three or more nodes", () => {
  const running: System[] = [];

  afterEach(async () => {
    for (const node of running.reverse()) await node.shutdown().catch(() => {});
    running.length = 0;
  });

  async function start(nodeId: string, port: number, seeds: string[]): Promise<System> {
    const node = await startNode(nodeId, port, seeds);
    running.push(node);
    return node;
  }

  it("every node resolves every other node's names and group members", async () => {
    const [hubPort, aPort, bPort] = await freePortRanges(3);
    const seeds = [`127.0.0.1:${hubPort + 2}`];
    const hub = await start("hub", hubPort, []);
    const a = await start("a", aPort, seeds);
    const b = await start("b", bPort, seeds);
    const nodes = [hub, a, b];

    const ids = new Map<string, string>();
    for (const node of nodes) {
      const ref = node.spawn(Svc, { name: `svc.${node.nodeId}` });
      node.joinGroup("all", ref);
      ids.set(`svc.${node.nodeId}`, ref.id.id);
    }
    const allIds = [...ids.values()].sort();

    await vi.waitFor(async () => {
      for (const node of nodes) {
        for (const [name, id] of ids) {
          expect(await resolve(node, name), `${node.nodeId} -> ${name}`).toBe(id);
        }
        expect(node.getGroup("all").map((r) => r.id.id).sort()).toEqual(allIds);
      }
    }, WAIT);

    // Calls by name reach the remote actor from every node.
    for (const node of nodes) {
      for (const [name, id] of ids) {
        const ref = await node.getActorByName(name);
        expect(await ref!.call("whoami")).toBe(id);
      }
    }
  }, 30_000);

  it("a node that joins later receives later registrations and unregistrations", async () => {
    const [hubPort, aPort, bPort, cPort] = await freePortRanges(4);
    const seeds = [`127.0.0.1:${hubPort + 2}`];
    const hub = await start("hub", hubPort, []);
    const a = await start("a", aPort, seeds);
    const b = await start("b", bPort, seeds);
    const hubSvc = hub.spawn(Svc, { name: "svc.hub" });
    a.spawn(Svc, { name: "svc.a" });

    await vi.waitFor(async () => {
      expect(await resolve(b, "svc.hub")).toBe(hubSvc.id.id);
      expect(await resolve(b, "svc.a")).not.toBeNull();
    }, WAIT);

    const c = await start("c", cPort, seeds);
    const nodes = [hub, a, b, c];
    await vi.waitFor(async () => {
      expect(await resolve(c, "svc.hub")).toBe(hubSvc.id.id);
      expect(await resolve(c, "svc.a")).not.toBeNull();
    }, WAIT);

    // After the fourth join: a new registration on an early node and an
    // unregistration on the hub reach every node, including the joiner.
    const late = a.spawn(Svc, { name: "svc.late" });
    const fromC = c.spawn(Svc, { name: "svc.c" });
    await hub.stop(hubSvc);

    await vi.waitFor(async () => {
      for (const node of nodes) {
        expect(await resolve(node, "svc.late"), node.nodeId).toBe(late.id.id);
        expect(await resolve(node, "svc.c"), node.nodeId).toBe(fromC.id.id);
        expect(await resolve(node, "svc.hub"), node.nodeId).toBeNull();
      }
    }, WAIT);
  }, 40_000);

  it("a peer that leaves and comes back is reachable again", async () => {
    const [hubPort, aPort, bPort] = await freePortRanges(3);
    const seeds = [`127.0.0.1:${hubPort + 2}`];
    const hub = await start("hub", hubPort, []);
    const a = await start("a", aPort, seeds);
    const b1 = await startNode("b", bPort, seeds);
    const hubSvc = hub.spawn(Svc, { name: "svc.hub" });
    const aSvc = a.spawn(Svc, { name: "svc.a" });
    b1.spawn(Svc, { name: "svc.b" });

    await vi.waitFor(async () => {
      expect(await resolve(hub, "svc.b")).not.toBeNull();
      expect(await resolve(a, "svc.b")).not.toBeNull();
    }, WAIT);

    // Clean leave: the others drop b's names.
    await b1.shutdown();
    await vi.waitFor(async () => {
      expect(await resolve(hub, "svc.b")).toBeNull();
      expect(await resolve(a, "svc.b")).toBeNull();
    }, WAIT);

    // ZeroMQ releases bound ports asynchronously after close().
    await vi.waitFor(async () => expect(await isFreeRange(bPort)).toBe(true), {
      timeout: 5000,
      interval: 50,
    });
    const b2 = await start("b", bPort, seeds);
    const bSvc = b2.spawn(Svc, { name: "svc.b" });

    await vi.waitFor(async () => {
      for (const node of [hub, a]) {
        expect(await resolve(node, "svc.b"), node.nodeId).toBe(bSvc.id.id);
      }
      expect(await resolve(b2, "svc.hub")).toBe(hubSvc.id.id);
      expect(await resolve(b2, "svc.a")).toBe(aSvc.id.id);
    }, WAIT);

    // Calls in both directions reach the right actor.
    expect(await (await a.getActorByName("svc.b"))!.call("whoami")).toBe(bSvc.id.id);
    expect(await (await b2.getActorByName("svc.a"))!.call("whoami")).toBe(aSvc.id.id);
  }, 40_000);
});
