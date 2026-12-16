// test/shutdown_cleanup.test.ts
//
// A clean ActorSystem.shutdown() must run the same per-actor cleanup as
// stop(): children before parents, timers and idle timeouts cancelled,
// watchers and linked actors (local and remote) notified with reason
// "normal", and remote children stopped, all bounded by the shutdown timeout.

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
    if (message.type === "reasons") {
      return {
        downs: this.downs.map((m) => m.reason.type),
        exits: this.exits.map((m) => m.reason.type),
      };
    }
  }
}

class TargetActor extends Actor {
  handleCall(): string {
    return "pong";
  }
}

/** Ticks forever and has an idle timeout, so it owns live timer handles. */
class TickingActor extends Actor {
  init(): void {
    this.sendInterval({ type: "tick" }, 10);
    this.setIdleTimeout(60_000);
  }
  handleCast(): void {}
}

/** Never finishes terminating. */
class StuckActor extends TickingActor {
  terminate(): Promise<void> {
    return new Promise(() => {});
  }
}

describe("ActorSystem.shutdown runs stop() cleanup", () => {
  let node1: ActorSystem;
  let node2: ActorSystem;

  beforeEach(async () => {
    const transport1 = new InMemoryTransport("node1");
    const transport2 = new InMemoryTransport("node2");
    transport1.setPeer("node2", transport2);
    transport2.setPeer("node1", transport1);
    node1 = new ActorSystem(new EventCluster("node1"), transport1, new LocalRegistry());
    node2 = new ActorSystem(new EventCluster("node2"), transport2, new LocalRegistry());
    await node1.start();
    await node2.start();
  });

  afterEach(async () => {
    await node1.shutdown();
    await node2.shutdown();
  });

  /** A watcher on node1 watching and linked to an actor on node2. */
  async function watchAndLinkRemote(targetClass: new () => Actor = TargetActor) {
    const watcher = node1.spawn(WatcherActor);
    const target = node2.spawn(targetClass);
    watcher.cast({ type: "watch", target });
    watcher.cast({ type: "link", target });
    await vi.waitFor(() => {
      expect((node2 as any).remoteWatchers.size).toBe(1);
      expect((node2 as any).remoteLinkers.size).toBe(1);
    });
    return { watcher, target };
  }

  it("sends down and EXIT with reason normal to remote watchers and linkers", async () => {
    const { watcher } = await watchAndLinkRemote();

    await node2.shutdown();

    await vi.waitFor(async () =>
      expect(await watcher.call({ type: "reasons" })).toEqual({
        downs: ["normal"],
        exits: ["normal"],
      }),
    );
    // The watcher's node holds no stale entries for the stopped actor.
    expect((node1 as any).remoteWatches.size).toBe(0);
    expect((node1 as any).remoteLinks.size).toBe(0);
    // A later node-loss signal for the same peer does not deliver again.
    (node1 as any).handleNodeFailure("node2");
    await sleep(30);
    expect(await watcher.call({ type: "reasons" })).toEqual({
      downs: ["normal"],
      exits: ["normal"],
    });
  });

  it("notifies local watchers and stops children before their parents", async () => {
    const order: string[] = [];
    class Recorder extends Actor {
      handleCast(): void {}
      terminate(): void {
        order.push(this.self.id.name ?? "?");
      }
    }
    const parent = node1.spawn(Recorder, { name: "parent" });
    node1.spawnChild(parent, Recorder, { name: "child" });
    const watcher = node1.spawn(WatcherActor);
    watcher.cast({ type: "watch", target: parent });
    await sleep(20);
    const notify = vi.spyOn(node1, "notifyWatchers");

    await node1.shutdown();

    expect(order).toEqual(["child", "parent"]);
    expect(
      notify.mock.calls.some(
        ([ref, reason]) => ref.id.id === parent.id.id && reason.type === "normal",
      ),
    ).toBe(true);
  });

  it("cancels sendInterval timers and idle timeouts", async () => {
    const ref = node1.spawn(TickingActor);
    await sleep(30);
    const actor = (node1 as any).actors.get(ref.id.id) as Actor;
    expect(actor.context.timers.size).toBe(1);
    expect(actor.context.idleTimeoutHandle).toBeDefined();
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

    await node1.shutdown();

    expect(actor.context.timers.size).toBe(0);
    expect(actor.context.idleTimeoutHandle).toBeUndefined();
    expect(clearIntervalSpy).toHaveBeenCalled();
    clearIntervalSpy.mockRestore();
  });

  it("force-cleans an actor whose terminate hangs, within the timeout", async () => {
    const { watcher, target } = await watchAndLinkRemote(StuckActor);
    const actor = (node2 as any).actors.get(target.id.id) as Actor;

    const start = performance.now();
    await node2.shutdown({ timeout: 200 });
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(1500);
    expect((node2 as any).actors.size).toBe(0);
    expect(actor.context.timers.size).toBe(0);
    expect(actor.context.idleTimeoutHandle).toBeUndefined();
    await vi.waitFor(async () =>
      expect(await watcher.call({ type: "reasons" })).toEqual({
        downs: ["normal"],
        exits: ["normal"],
      }),
    );
  });

  it("stops remote children of shutting-down actors", async () => {
    node1.registerActorClass(TargetActor);
    node2.registerActorClass(TargetActor);
    const parent = node1.spawn(TargetActor);
    const child = await node1.spawnChildRemote(parent, TargetActor, "node2");
    expect(child).not.toBeNull();
    expect((node2 as any).actors.has(child!.id.id)).toBe(true);

    await node1.shutdown();

    expect((node2 as any).actors.has(child!.id.id)).toBe(false);
    expect((node1 as any).remoteChildren.size).toBe(0);
  });

  it("bounds an unanswered remote-child stop by the shutdown timeout", async () => {
    node1.registerActorClass(TargetActor);
    node2.registerActorClass(TargetActor);
    const parent = node1.spawn(TargetActor);
    const child = await node1.spawnChildRemote(parent, TargetActor, "node2");
    expect(child).not.toBeNull();
    // node2 stops answering requests (as if unreachable).
    const transport2 = (node2 as any).transport as InMemoryTransport;
    (transport2 as any).requestHandler = () => new Promise(() => {});
    const request = vi.spyOn((node1 as any).transport as InMemoryTransport, "request");

    const start = performance.now();
    await node1.shutdown({ timeout: 300 });
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(1500);
    expect((node1 as any).actors.size).toBe(0);
    // The stop request was sent, with the remaining shutdown time as timeout.
    const stopCall = request.mock.calls.find(([, msg]) => msg?.type === "child:stop");
    expect(stopCall).toBeDefined();
    expect(stopCall![2]).toBeLessThanOrEqual(300);
  });
});
