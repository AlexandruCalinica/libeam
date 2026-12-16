// test/node_failure_detection.test.ts
//
// Every node-failure detection (heartbeat node_failed, cluster member_leave
// from a gossip timeout or a graceful leave, member_restart with a new
// generation) must reach ActorSystem.handleNodeFailure, once per outage.
// Uses an EventEmitter cluster so each detector can be fired deterministically.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import {
  Actor,
  ActorRef,
  ActorSystem,
  Cluster,
  DownMessage,
  ExitMessage,
  InfoMessage,
  InMemoryTransport,
  LocalRegistry,
} from "../src";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class EventCluster extends EventEmitter implements Cluster {
  constructor(public readonly nodeId: string) {
    super();
  }
  getMembers(): string[] {
    return [this.nodeId];
  }
}

class WatcherActor extends Actor {
  downs: DownMessage[] = [];
  exits: ExitMessage[] = [];

  init(): void {
    this.setTrapExit(true);
  }

  handleInfo(message: InfoMessage): void {
    if (message.type === "down") this.downs.push(message);
    if (message.type === "exit") this.exits.push(message);
  }

  handleCast(message: { type: string; target: ActorRef }): void {
    if (message.type === "watch") this.watch(message.target);
    if (message.type === "link") this.link(message.target);
  }

  handleCall(message: { type: string }): any {
    if (message.type === "downs") return this.downs;
    if (message.type === "exits") return this.exits;
  }
}

class TargetActor extends Actor {
  handleCall(): string {
    return "pong";
  }
}

describe("node failure detection reaches handleNodeFailure", () => {
  let cluster1: EventCluster;
  let node1: ActorSystem;
  let node2: ActorSystem;

  beforeEach(async () => {
    cluster1 = new EventCluster("node1");
    const transport1 = new InMemoryTransport("node1");
    const transport2 = new InMemoryTransport("node2");
    transport1.setPeer("node2", transport2);
    transport2.setPeer("node1", transport1);
    node1 = new ActorSystem(cluster1, transport1, new LocalRegistry());
    node2 = new ActorSystem(new EventCluster("node2"), transport2, new LocalRegistry());
    await node1.start();
    await node2.start();
  });

  afterEach(async () => {
    await node1.shutdown();
    await node2.shutdown();
  });

  /** A watcher on node1 watching (and optionally linked to) an actor on node2. */
  async function watchRemote(opts: { link?: boolean } = {}) {
    const watcher = node1.spawn(WatcherActor);
    const target = node2.spawn(TargetActor);
    await target.call("ping");
    watcher.cast({ type: "watch", target });
    if (opts.link) watcher.cast({ type: "link", target });
    await sleep(30); // watch:add / link:add answered
    return { watcher, target };
  }

  it("delivers down when the cluster reports a failure (gossip timeout)", async () => {
    const { watcher, target } = await watchRemote();

    cluster1.emit("member_leave", "node2", { reason: "failed" });

    await vi.waitFor(async () => expect(await watcher.call({ type: "downs" })).toHaveLength(1));
    const [down] = (await watcher.call({ type: "downs" })) as DownMessage[];
    expect(down.actorRef.id.id).toBe(target.id.id);
    expect(down.reason.type).toBe("killed");
  });

  it("delivers an exit signal to linked actors on a cluster-reported failure", async () => {
    const { watcher, target } = await watchRemote({ link: true });

    cluster1.emit("member_leave", "node2", { reason: "failed" });

    await vi.waitFor(async () => expect(await watcher.call({ type: "exits" })).toHaveLength(1));
    const [exit] = (await watcher.call({ type: "exits" })) as ExitMessage[];
    expect(exit.actorRef.id.id).toBe(target.id.id);
    expect(exit.reason.type).toBe("killed");
  });

  it("closes remaining watches and links once a gracefully leaving node is removed", async () => {
    const { watcher } = await watchRemote({ link: true });
    const remoteChildren = vi.spyOn(node1 as any, "_handleNodeFailureForRemoteChildren");

    // Announcement: the node is still stopping its actors, which send their
    // own down/exit with the real reason. Nothing is closed yet.
    cluster1.emit("member_leave", "node2", { reason: "left", removed: false });
    await sleep(50);
    expect(await watcher.call({ type: "downs" })).toHaveLength(0);

    // Removed from membership: close what is still open.
    cluster1.emit("member_leave", "node2", { reason: "left", removed: true });
    await vi.waitFor(async () => expect(await watcher.call({ type: "downs" })).toHaveLength(1));
    await vi.waitFor(async () => expect(await watcher.call({ type: "exits" })).toHaveLength(1));
    const [down] = (await watcher.call({ type: "downs" })) as DownMessage[];
    const [exit] = (await watcher.call({ type: "exits" })) as ExitMessage[];
    expect(down.reason.type).toBe("normal");
    expect(exit.reason.type).toBe("normal");
    // A graceful leave is not a crash: remote children are not restarted.
    expect(remoteChildren).not.toHaveBeenCalled();
  });

  it("accepts a bare member_leave(nodeId) from custom clusters", async () => {
    const { watcher } = await watchRemote();

    cluster1.emit("member_leave", "node2");

    await vi.waitFor(async () => expect(await watcher.call({ type: "downs" })).toHaveLength(1));
  });

  it("handles a failure once when heartbeat and gossip both report it", async () => {
    const { watcher } = await watchRemote({ link: true });
    const handled = vi.spyOn(node1 as any, "_handleNodeFailureForRemoteChildren");

    (node1 as any).heartbeatManager.emit("node_failed", "node2");
    cluster1.emit("member_leave", "node2", { reason: "failed" });
    (node1 as any).heartbeatManager.emit("node_failed", "node2");
    await sleep(50);

    expect(await watcher.call({ type: "downs" })).toHaveLength(1);
    expect(await watcher.call({ type: "exits" })).toHaveLength(1);
    expect(handled).toHaveBeenCalledTimes(1);
  });

  it("handles a graceful leave once, even if a failure is reported afterwards", async () => {
    const { watcher } = await watchRemote();
    const watches = vi.spyOn(node1 as any, "_handleNodeFailureForWatches");

    cluster1.emit("member_leave", "node2", { reason: "left", removed: false });
    cluster1.emit("member_leave", "node2", { reason: "left", removed: true });
    cluster1.emit("member_leave", "node2", { reason: "left", removed: true });
    (node1 as any).heartbeatManager.emit("node_failed", "node2");
    await sleep(50);

    expect(await watcher.call({ type: "downs" })).toHaveLength(1);
    expect(watches).toHaveBeenCalledTimes(1);
  });

  it("treats a rejoined node as alive: a later failure is handled again", async () => {
    const first = await watchRemote();
    cluster1.emit("member_leave", "node2", { reason: "failed" });
    await vi.waitFor(async () => expect(await first.watcher.call({ type: "downs" })).toHaveLength(1));

    cluster1.emit("member_join", "node2");
    const second = await watchRemote();
    (node1 as any).heartbeatManager.emit("node_failed", "node2");

    await vi.waitFor(async () => expect(await second.watcher.call({ type: "downs" })).toHaveLength(1));
    expect(await first.watcher.call({ type: "downs" })).toHaveLength(1);
  });

  it("handles a real failure after a false heartbeat report once gossip shows the node alive", async () => {
    (node1 as any).heartbeatManager.emit("node_failed", "node2"); // false positive
    cluster1.emit("member_update", "node2"); // gossip: node2 is alive

    const { watcher } = await watchRemote();
    cluster1.emit("member_leave", "node2", { reason: "failed" }); // real failure

    await vi.waitFor(async () => expect(await watcher.call({ type: "downs" })).toHaveLength(1));
  });

  it("treats a restart with a new generation as the loss of the old incarnation", async () => {
    const first = await watchRemote();

    cluster1.emit("member_restart", "node2", { generation: 2, previousGeneration: 1 });
    await vi.waitFor(async () => expect(await first.watcher.call({ type: "downs" })).toHaveLength(1));

    // The new incarnation is alive: a later failure is handled again.
    const second = await watchRemote();
    cluster1.emit("member_leave", "node2", { reason: "failed" });
    await vi.waitFor(async () => expect(await second.watcher.call({ type: "downs" })).toHaveLength(1));
  });

  it("ignores membership events after shutdown", async () => {
    const handle = vi.spyOn(node1, "handleNodeFailure");
    await node1.shutdown();

    cluster1.emit("member_leave", "node2", { reason: "failed" });

    expect(handle).not.toHaveBeenCalled();
  });
});
