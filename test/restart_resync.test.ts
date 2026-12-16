// test/restart_resync.test.ts
//
// When a peer restarts quickly (new gossip generation, no member_leave),
// survivors only get member_restart. RegistrySync and ProcessGroupManager
// must then drop the old incarnation's entries, accept the new incarnation's
// registrations, and resync state in both directions.

import { describe, it, expect, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { Cluster, MemberRestartInfo } from "../src/cluster";
import { RegistrySync } from "../src/registry_sync";
import { ProcessGroupManager } from "../src/process_group";
import { Transport } from "../src/transport";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
  /** The node's process is gone: it receives nothing more. */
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

interface Node {
  cluster: EventCluster;
  registry: RegistrySync;
  groups: ProcessGroupManager;
  /** Gossip generation of this incarnation (a start timestamp). */
  generation: number;
}

describe("registry and process groups after a quick peer restart", () => {
  const nodes: Node[] = [];
  afterEach(async () => {
    for (const n of nodes) {
      await n.registry.disconnect();
      await n.groups.disconnect();
    }
    nodes.length = 0;
  });

  async function start(bus: Bus, nodeId: string): Promise<Node> {
    // A new incarnation starts strictly after the previous one's last write,
    // and registers strictly after its own start.
    await sleep(2);
    const generation = Date.now();
    await sleep(2);
    const cluster = new EventCluster(nodeId);
    const transport = bus.transport(nodeId);
    const node: Node = {
      cluster,
      registry: new RegistrySync(nodeId, transport, cluster),
      groups: new ProcessGroupManager(nodeId, transport, cluster),
      generation,
    };
    await node.registry.connect();
    await node.groups.connect();
    nodes.push(node);
    return node;
  }

  function restartSeenBy(survivor: Node, restarted: Node, previous: Node): void {
    const info: MemberRestartInfo = {
      generation: restarted.generation,
      previousGeneration: previous.generation,
    };
    survivor.cluster.emit("member_restart", restarted.cluster.nodeId, info);
    survivor.cluster.emit("member_update", restarted.cluster.nodeId);
  }

  /** A and B up; B registered names and joined a group; A knows. Then B crashes. */
  async function scenario() {
    const bus = new Bus();
    const a = await start(bus, "A");
    const b1 = await start(bus, "B");
    await a.registry.register("a-svc", "A", "a-1");
    a.groups.join("a-group", { nodeId: "A", actorId: "a-1" });
    await b1.registry.register("svc", "B", "old-1");
    await b1.registry.register("svc", "B", "old-1"); // old clock counter > 1
    await b1.registry.register("only-old", "B", "old-2");
    b1.groups.join("g", { nodeId: "B", actorId: "old-1" });
    expect(await a.registry.lookup("svc")).toEqual({ nodeId: "B", actorId: "old-1" });
    expect(a.groups.getMembers("g").map((m) => m.actorId)).toEqual(["old-1"]);

    bus.drop("B"); // crash: no unregister, no leave
    const b2 = await start(bus, "B");
    return { bus, a, b1, b2 };
  }

  it("drops the old incarnation's names and group members", async () => {
    const { a, b1, b2 } = await scenario();
    restartSeenBy(a, b2, b1);

    expect(await a.registry.lookup("svc")).toBeNull();
    expect(await a.registry.lookup("only-old")).toBeNull();
    expect(a.groups.getMembers("g")).toEqual([]);
  });

  it("accepts the new incarnation's registrations even though its clock restarted", async () => {
    const { a, b1, b2 } = await scenario();
    restartSeenBy(a, b2, b1);
    await b2.registry.register("svc", "B", "new-1");
    b2.groups.join("g", { nodeId: "B", actorId: "new-1" });

    expect(await a.registry.lookup("svc")).toEqual({ nodeId: "B", actorId: "new-1" });
    expect(a.groups.getMembers("g").map((m) => m.actorId)).toEqual(["new-1"]);
  });

  it("keeps the new incarnation's entries that arrive before member_restart", async () => {
    const { a, b1, b2 } = await scenario();
    // The new incarnation publishes before the survivor sees its new generation.
    await b2.registry.register("svc", "B", "new-1");
    b2.groups.join("g", { nodeId: "B", actorId: "new-1" });
    expect(await a.registry.lookup("svc")).toEqual({ nodeId: "B", actorId: "new-1" });

    restartSeenBy(a, b2, b1);

    expect(await a.registry.lookup("svc")).toEqual({ nodeId: "B", actorId: "new-1" });
    expect(await a.registry.lookup("only-old")).toBeNull();
    // The group member is dropped with the node's others, then re-sent on request.
    await vi.waitFor(() =>
      expect(a.groups.getMembers("g").map((m) => m.actorId)).toEqual(["new-1"]),
    );
  });

  it("sends the survivor's names and group members to the new incarnation", async () => {
    const { a, b1, b2 } = await scenario();
    expect(await b2.registry.lookup("a-svc")).toBeNull();
    expect(b2.groups.getMembers("a-group")).toEqual([]);

    restartSeenBy(a, b2, b1);

    expect(await b2.registry.lookup("a-svc")).toEqual({ nodeId: "A", actorId: "a-1" });
    expect(b2.groups.getMembers("a-group").map((m) => m.actorId)).toEqual(["a-1"]);
  });

  it("still lets a newer write from another node win by vector clock", async () => {
    const bus = new Bus();
    const a = await start(bus, "A");
    const b = await start(bus, "B");
    await b.registry.register("svc", "B", "b-1");
    await a.registry.register("svc", "A", "a-1"); // A has seen B's write: clock is after
    expect(await b.registry.lookup("svc")).toEqual({ nodeId: "A", actorId: "a-1" });
    expect(await a.registry.lookup("svc")).toEqual({ nodeId: "A", actorId: "a-1" });
  });
});
