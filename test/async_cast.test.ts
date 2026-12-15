import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createSystem, createActor, System, Actor, ActorRef } from "../src";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Async cast handlers must be awaited by the mailbox: one handler at a time,
 * in order, with rejections routed to the supervisor.
 */
describe("async cast handlers", () => {
  let system: System;
  let unhandled: unknown[];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(() => {
    unhandled = [];
    process.on("unhandledRejection", onUnhandled);
    system = createSystem({ nodeId: "async-cast" });
  });

  afterEach(async () => {
    process.off("unhandledRejection", onUnhandled);
    await system.shutdown();
  });

  /** Functional actor recording overlap and order of async casts. */
  function makeWorker() {
    const stats = { active: 0, maxActive: 0, log: [] as string[], runs: 0 };
    const Worker = createActor((ctx, self) =>
      self
        .onCast("work", async (tag: string, ms = 20) => {
          stats.runs++;
          stats.active++;
          stats.maxActive = Math.max(stats.maxActive, stats.active);
          stats.log.push(`${tag}:start`);
          await sleep(ms);
          stats.log.push(`${tag}:end`);
          stats.active--;
        })
        .onCall("log", () => [...stats.log]),
    );
    return { Worker, stats };
  }

  it("runs concurrent async casts one at a time, in order", async () => {
    const { Worker, stats } = makeWorker();
    const ref = system.spawn(Worker);

    ref.cast("work", "a");
    ref.cast("work", "b");
    ref.cast("work", "c");

    await vi.waitFor(() => expect(stats.log).toHaveLength(6));
    expect(stats.maxActive).toBe(1);
    expect(stats.log).toEqual([
      "a:start", "a:end",
      "b:start", "b:end",
      "c:start", "c:end",
    ]);
  });

  it("makes a call sent after an async cast wait for that cast", async () => {
    const { Worker } = makeWorker();
    const ref = system.spawn(Worker);

    ref.cast("work", "a", 30);
    const log = await ref.call("log");

    expect(log).toEqual(["a:start", "a:end"]);
  });

  it("routes a rejected async cast handler to the supervisor", async () => {
    let inits = 0;
    const Failing = createActor((ctx, self) => {
      inits++;
      return self
        .onCast("fail", async () => {
          await sleep(5);
          throw new Error("async cast boom");
        })
        .onCall("ping", () => "pong");
    });

    const handleCrash = vi.spyOn((system.system as any).supervisor, "handleCrash");
    const ref = system.spawn(Failing);
    expect(inits).toBe(1);

    ref.cast("fail");

    await vi.waitFor(() => expect(handleCrash).toHaveBeenCalledTimes(1));
    const [, err] = handleCrash.mock.calls[0] as [ActorRef, Error];
    expect(err.message).toBe("async cast boom");
    // Default one-for-one strategy restarts the actor, as for a sync throw.
    await vi.waitFor(() => expect(inits).toBe(2));
    await sleep(20);
    expect(unhandled).toEqual([]);
  });

  it("awaits async casts delivered by timers", async () => {
    const stats = { active: 0, maxActive: 0, log: [] as number[] };
    const Ticker = createActor((ctx, self) => {
      for (const n of [1, 2, 3]) {
        self.sendAfter({ method: "tick", args: [n] }, 0);
      }
      return self.onCast("tick", async (n: number) => {
        stats.active++;
        stats.maxActive = Math.max(stats.maxActive, stats.active);
        await sleep(15);
        stats.log.push(n);
        stats.active--;
      });
    });

    system.spawn(Ticker);

    await vi.waitFor(() => expect(stats.log).toHaveLength(3));
    expect(stats.maxActive).toBe(1);
    expect(stats.log).toEqual([1, 2, 3]);
  });

  describe("_syncLocalCast fast path", () => {
    it("runs an async handler exactly once and holds later casts until it settles", async () => {
      const { Worker, stats } = makeWorker();
      const ref = system.spawn(Worker);
      await ref.call("log"); // let the actor go idle

      const consumed = system.system._syncLocalCast(ref.id.id, {
        method: "work",
        args: ["fast", 30],
      });
      // The handler has started, so the caller must not re-send it.
      expect(consumed).toBe(true);
      expect(stats.runs).toBe(1);

      ref.cast("work", "queued", 5);

      await vi.waitFor(() => expect(stats.log).toHaveLength(4));
      expect(stats.runs).toBe(2);
      expect(stats.maxActive).toBe(1);
      expect(stats.log).toEqual([
        "fast:start", "fast:end",
        "queued:start", "queued:end",
      ]);
    });

    it("routes a rejection from a handed-over handler to the supervisor", async () => {
      const Failing = createActor((ctx, self) =>
        self.onCast("fail", async () => {
          await sleep(5);
          throw new Error("fast boom");
        }),
      );
      const handleCrash = vi.spyOn((system.system as any).supervisor, "handleCrash");
      const ref = system.spawn(Failing);
      await sleep(5);

      expect(system.system._syncLocalCast(ref.id.id, { method: "fail", args: [] })).toBe(true);

      await vi.waitFor(() => expect(handleCrash).toHaveBeenCalledTimes(1));
      expect((handleCrash.mock.calls[0][1] as Error).message).toBe("fast boom");
      await sleep(20);
      expect(unhandled).toEqual([]);
    });

    it("does not overtake messages already in the mailbox", async () => {
      const { Worker, stats } = makeWorker();
      const ref = system.spawn(Worker);
      await ref.call("log");

      ref.cast("work", "first", 5); // enqueued, not yet processed
      const consumed = system.system._syncLocalCast(ref.id.id, {
        method: "work",
        args: ["second", 5],
      });

      expect(consumed).toBe(false);
      expect(stats.runs).toBe(0);
    });

    it("still processes synchronous class-actor casts inline", () => {
      let count = 0;
      class Counter extends Actor {
        handleCast() {
          count++;
        }
      }
      const ref = system.system.spawn(Counter);
      expect(system.system._syncLocalCast(ref.id.id, "inc")).toBe(true);
      expect(count).toBe(1);
    });
  });
});
