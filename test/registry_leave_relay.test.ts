// test/registry_leave_relay.test.ts
//
// RegistrySync.republishAll() relays every known name, including other
// nodes'. A relayed copy of a departed node's name must not bring the name
// back after this node already dropped it on member_leave.

import { describe, it, expect, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { Cluster } from "../src/cluster";
import { RegistrySync, DEPARTED_NODE_TTL_MS } from "../src/registry_sync";
import { Transport } from "../src/transport";

/** In-process PUB/SUB bus: each node's publishes reach the other subscribers. */
class Bus {
  private subs = new Map<string, Map<string, (msg: any) => void>>();
  transport(nodeId: string): Transport {
    return {
      subscribe: async (topic: string, handler: (msg: any) => void) => {
        if (!this.subs.has(topic)) this.subs.set(topic, new Map());
        this.subs.get(topic)!.set(nodeId, handler);
      },
      publish: (topic: string, msg: any) => {
        for (const [id, handler] of this.subs.get(topic) ?? []) {
          if (id !== nodeId) handler(JSON.parse(JSON.stringify(msg)));
        }
      },
      updatePeers: () => {},
    } as unknown as Transport;
  }
  drop(nodeId: string): void {
    for (const handlers of this.subs.values()) handlers.delete(nodeId);
  }
}

class EventCluster extends EventEmitter implements Cluster {
  constructor(public readonly nodeId: string) {
    super();
  }
  getMembers(): string[] {
    return [this.nodeId];
  }
}

describe("registry relays after a node leaves", () => {
  const registries: RegistrySync[] = [];
  afterEach(async () => {
    for (const r of registries) await r.disconnect();
    registries.length = 0;
  });

  async function start(bus: Bus, nodeId: string) {
    const cluster = new EventCluster(nodeId);
    const registry = new RegistrySync(nodeId, bus.transport(nodeId), cluster);
    await registry.connect();
    registries.push(registry);
    return { cluster, registry };
  }

  async function scenario() {
    const bus = new Bus();
    const a = await start(bus, "A");
    const b = await start(bus, "B");
    const c = await start(bus, "C");
    await c.registry.register("c-svc", "C", "c-1");
    expect(await a.registry.lookup("c-svc")).toEqual({ nodeId: "C", actorId: "c-1" });
    expect(await b.registry.lookup("c-svc")).toEqual({ nodeId: "C", actorId: "c-1" });
    return { bus, a, b, c };
  }

  it("ignores a third node's relay of a departed node's name", async () => {
    const { bus, a, b } = await scenario();
    bus.drop("C");
    a.cluster.emit("member_leave", "C");
    expect(await a.registry.lookup("c-svc")).toBeNull();

    // B has not seen the leave yet and runs anti-entropy.
    b.registry.republishAll();
    expect(await a.registry.lookup("c-svc")).toBeNull();
  });

  it("accepts the node's names again once it rejoins or restarts", async () => {
    const { bus, a } = await scenario();
    a.cluster.emit("member_leave", "C");
    bus.drop("C");

    const c2 = await start(bus, "C");
    a.cluster.emit("member_join", "C");
    await c2.registry.register("c-svc", "C", "c-2");
    expect(await a.registry.lookup("c-svc")).toEqual({ nodeId: "C", actorId: "c-2" });

    a.cluster.emit("member_leave", "C");
    expect(await a.registry.lookup("c-svc")).toBeNull();
    a.cluster.emit("member_restart", "C");
    await c2.registry.register("c-svc2", "C", "c-3");
    expect(await a.registry.lookup("c-svc2")).toEqual({ nodeId: "C", actorId: "c-3" });
  });
});

describe("departed-node expiry", () => {
  afterEach(() => vi.useRealTimers());

  it("blocks relays within the TTL and forgets departed nodes after it", async () => {
    vi.useFakeTimers();
    const bus = new Bus();
    const make = async (nodeId: string) => {
      const cluster = new EventCluster(nodeId);
      const registry = new RegistrySync(nodeId, bus.transport(nodeId), cluster);
      await registry.connect();
      return { cluster, registry };
    };
    const a = await make("A");
    const b = await make("B");
    await b.registry.register("x-svc", "X", "x-1"); // B knows a name owned by X

    for (const id of ["X", "Y", "Z"]) a.cluster.emit("member_leave", id);
    const departed = () => (a.registry as any).departedNodes as Map<string, number>;
    expect(departed().size).toBe(3);

    vi.advanceTimersByTime(DEPARTED_NODE_TTL_MS - 1000);
    b.registry.republishAll();
    expect(await a.registry.lookup("x-svc")).toBeNull();

    vi.advanceTimersByTime(2000);
    a.cluster.emit("member_leave", "W"); // the next leave prunes expired entries
    expect([...departed().keys()]).toEqual(["W"]);

    await a.registry.disconnect();
    await b.registry.disconnect();
  });
});
