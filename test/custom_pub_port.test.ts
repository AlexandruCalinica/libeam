// test/custom_pub_port.test.ts
//
// createSystem with `ports: { rpc, pub, gossip }` where pub is not rpc + 1.
// Nodes announce their PUB address via gossip; peers must use it instead of
// assuming rpc + 1. Peers that announce none (older nodes) get rpc + 1.

import { describe, it, expect, afterEach, vi } from "vitest";
import { Actor, createSystem, System, ZeroMQTransport } from "../src";
import { freePortRanges, isFreeTcp } from "./fixtures/ports";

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

const WAIT = { timeout: 10_000, interval: 100 };

describe("PUB address announced via gossip", () => {
  const running: System[] = [];
  const transports: ZeroMQTransport[] = [];

  afterEach(async () => {
    for (const node of running.reverse()) await node.shutdown().catch(() => {});
    running.length = 0;
    for (const t of transports) await t.disconnect().catch(() => {});
    transports.length = 0;
  });

  it("names and groups reach every node when pub is not rpc + 1", async () => {
    // Two ranges per node: rpc and gossip from one, pub from the other.
    const ranges = await freePortRanges(6);
    const seeds = [`127.0.0.1:${ranges[0] + 2}`];
    const nodes: System[] = [];
    for (const [i, nodeId] of ["hub", "a", "b"].entries()) {
      const [main, other] = [ranges[2 * i], ranges[2 * i + 1]];
      const node = await createSystem({
        type: "distributed",
        nodeId,
        ports: { rpc: main, pub: other, gossip: main + 2 },
        bindAddress: "127.0.0.1",
        seedNodes: i === 0 ? [] : seeds,
        gossip: GOSSIP,
      });
      running.push(node);
      nodes.push(node);
    }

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
          expect((await node.getActorByName(name))?.id.id, `${node.nodeId} -> ${name}`).toBe(id);
        }
        expect(node.getGroup("all").map((r) => r.id.id).sort()).toEqual(allIds);
      }
    }, WAIT);

    const [hub, a] = nodes;
    expect(await (await a.getActorByName("svc.hub"))!.call("whoami")).toBe(ids.get("svc.hub"));
    expect(await (await hub.getActorByName("svc.a"))!.call("whoami")).toBe(ids.get("svc.a"));
  }, 30_000);

  it("the transport uses an announced PUB address, else rpc + 1, and reconnects on change", async () => {
    const [r1, r2, r3, r4] = await freePortRanges(4);
    const make = async (nodeId: string, rpcPort: number, pubPort: number) => {
      const t = new ZeroMQTransport({ nodeId, rpcPort, pubPort, bindAddress: "127.0.0.1" });
      await t.connect();
      transports.push(t);
      return t;
    };
    const receiver = await make("r", r1, r1 + 1);
    const custom = await make("custom", r2, r3); // pub is not rpc + 1
    const legacy = await make("legacy", r4, r4 + 1); // announces nothing
    const received: string[] = [];
    await receiver.subscribe("t", (msg) => received.push(msg.from));

    const expectFrom = async (senders: ZeroMQTransport[]) => {
      received.length = 0;
      await vi.waitFor(async () => {
        for (const s of senders) await s.publish("t", { from: s.getNodeId() });
        for (const s of senders) expect(received).toContain(s.getNodeId());
      }, { timeout: 5000, interval: 100 });
    };

    receiver.updatePeers([
      ["custom", `tcp://127.0.0.1:${r2}`, `tcp://127.0.0.1:${r3}`],
      ["legacy", `tcp://127.0.0.1:${r4}`],
    ]);
    await expectFrom([custom, legacy]);

    // Announced address changes (e.g. the node restarted with another pub
    // port): the old endpoint is dropped and the new one connected.
    await custom.disconnect();
    transports.splice(transports.indexOf(custom), 1);
    // ZeroMQ releases bound ports asynchronously after close().
    await vi.waitFor(async () => expect(await isFreeTcp(r2)).toBe(true), {
      timeout: 5000,
      interval: 50,
    });
    const custom2 = await make("custom", r2, r3 + 1);
    receiver.updatePeers([
      ["custom", `tcp://127.0.0.1:${r2}`, `tcp://127.0.0.1:${r3 + 1}`],
      ["legacy", `tcp://127.0.0.1:${r4}`],
    ]);
    await expectFrom([custom2, legacy]);
  }, 20_000);
});
