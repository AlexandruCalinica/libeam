// test/gossip_node_failure.test.ts
//
// Two real nodes (ZeroMQ transport + UDP gossip + DistributedCluster +
// ActorSystem, wired like createSystem but with explicit heartbeat timing).
// A watcher on "hub" watches (and links to) an actor on "peer"; then "peer"
// dies without shutting down (no down/exit is sent by it). Whichever failure
// detector wins — gossip timeout or heartbeat — the watcher gets exactly one
// down and the linked actor exactly one EXIT.

import { describe, it, expect, afterEach, vi } from "vitest";
import * as net from "net";
import {
  Actor,
  ActorId,
  ActorRef,
  ActorSystem,
  DistributedCluster,
  DownMessage,
  ExitMessage,
  GossipProtocol,
  GossipUDP,
  HeartbeatConfig,
  InfoMessage,
  LocalRegistry,
  ZeroMQTransport,
} from "../src";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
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
    if (message.type === "downs") return this.downs.length;
    if (message.type === "exits") return this.exits.length;
    if (message.type === "reasons") {
      return [...this.downs, ...this.exits].map((m) => m.reason.type);
    }
  }
}

class TargetActor extends Actor {
  handleCall(): string {
    return "pong";
  }
}

interface Node {
  system: ActorSystem;
  cluster: DistributedCluster;
  gossip: GossipProtocol;
  transport: ZeroMQTransport;
  gossipAddress: string;
}

interface Timing {
  failureTimeoutMs: number;
  heartbeat: Partial<HeartbeatConfig>;
}

async function startNode(nodeId: string, timing: Timing, seeds: string[]): Promise<Node> {
  const [rpcPort, pubPort, gossipPort] = [await freePort(), await freePort(), await freePort()];
  const transport = new ZeroMQTransport({ nodeId, rpcPort, pubPort, bindAddress: "127.0.0.1" });
  await transport.connect();
  const gossipAddress = `127.0.0.1:${gossipPort}`;
  const gossip = new GossipProtocol(
    nodeId,
    `tcp://127.0.0.1:${rpcPort}`,
    gossipAddress,
    new GossipUDP({ address: "127.0.0.1", port: gossipPort }),
    {
      gossipIntervalMs: 100,
      cleanupIntervalMs: 100,
      failureTimeoutMs: timing.failureTimeoutMs,
      gossipFanout: 3,
      seedNodes: seeds,
    },
  );
  const cluster = new DistributedCluster(gossip);
  // updatePeers() takes the complete peer list.
  cluster.on("member_join", () => {
    transport.updatePeers(
      cluster
        .getLivePeers()
        .filter((p) => p.id !== nodeId && p.address)
        .map((p) => [p.id, p.address] as [string, string]),
    );
  });
  await cluster.start();
  const system = new ActorSystem(
    cluster,
    transport,
    new LocalRegistry(),
    undefined,
    timing.heartbeat,
  );
  await system.start();
  return { system, cluster, gossip, transport, gossipAddress };
}

/** Kill a node the way SIGKILL would: no leave, no actor shutdown, no messages. */
async function kill(node: Node): Promise<void> {
  await (node.system as any).heartbeatManager.stop();
  await node.gossip.stop(); // does not broadcast "leaving"
  await node.transport.disconnect();
}

// Heartbeat that never wins inside the test window.
const SLOW_HEARTBEAT: Partial<HeartbeatConfig> = { intervalMs: 60_000, timeoutMs: 60_000 };
// Heartbeat that detects a dead peer after ~2 × 250 ms (well before a 1.5 s
// gossip timeout), with a timeout loose enough not to misfire on a busy CI box.
const FAST_HEARTBEAT: Partial<HeartbeatConfig> = {
  intervalMs: 250,
  timeoutMs: 500,
  maxMissedHeartbeats: 2,
  staggerPings: false,
};

describe("node failure detected by gossip or heartbeat delivers down / EXIT", () => {
  let hub: Node | undefined;
  let peer: Node | undefined;
  let peerKilled = false;

  afterEach(async () => {
    if (peer && !peerKilled) await peer.system.shutdown().catch(() => {});
    if (peer) await peer.cluster.stop().catch(() => {});
    if (peer) await peer.transport.disconnect().catch(() => {});
    if (hub) {
      await hub.system.shutdown().catch(() => {});
      await hub.cluster.stop().catch(() => {});
      await hub.transport.disconnect().catch(() => {});
    }
    hub = peer = undefined;
    peerKilled = false;
  });

  async function setup(timing: Timing) {
    hub = await startNode("hub", timing, []);
    peer = await startNode("peer", timing, [hub.gossipAddress]);
    await vi.waitFor(
      () => {
        expect(hub!.cluster.getMembers()).toContain("peer");
        expect(peer!.cluster.getMembers()).toContain("hub");
      },
      { timeout: 5000, interval: 50 },
    );

    const target = peer.system.spawn(TargetActor);
    const remoteTarget = hub.system.getRef(new ActorId("peer", target.id.id));
    expect(await remoteTarget.call("ping")).toBe("pong");

    const watcher = hub.system.spawn(WatcherActor);
    watcher.cast({ type: "watch", target: remoteTarget });
    watcher.cast({ type: "link", target: remoteTarget });
    // Remote watch and link fully established before the kill.
    await vi.waitFor(
      () => expect((peer!.system as any).remoteWatchers.size).toBe(1),
      { timeout: 3000, interval: 20 },
    );
    await vi.waitFor(
      () => expect((peer!.system as any).remoteLinkers.size).toBe(1),
      { timeout: 3000, interval: 20 },
    );
    return { watcher };
  }

  async function expectOneDownAndExit(watcher: ActorRef, waitMs: number) {
    await vi.waitFor(
      async () => {
        expect(await watcher.call({ type: "downs" })).toBe(1);
        expect(await watcher.call({ type: "exits" })).toBe(1);
      },
      { timeout: waitMs, interval: 50 },
    );
    // Let the other detector fire too, then check nothing was delivered twice.
    await sleep(1500);
    expect(await watcher.call({ type: "downs" })).toBe(1);
    expect(await watcher.call({ type: "exits" })).toBe(1);
    expect(await watcher.call({ type: "reasons" })).toEqual(["killed", "killed"]);
  }

  it("delivers when gossip detects the failure first", async () => {
    const { watcher } = await setup({ failureTimeoutMs: 600, heartbeat: SLOW_HEARTBEAT });
    const heartbeatFailed = vi.fn();
    (hub!.system as any).heartbeatManager.on("node_failed", heartbeatFailed);

    await kill(peer!);
    peerKilled = true;

    await expectOneDownAndExit(watcher, 8000);
    expect(heartbeatFailed).not.toHaveBeenCalled();
  }, 20_000);

  it("delivers when the heartbeat detects the failure first", async () => {
    const { watcher } = await setup({ failureTimeoutMs: 20_000, heartbeat: FAST_HEARTBEAT });
    const gossipLeave = vi.fn();
    hub!.cluster.on("member_leave", gossipLeave);

    await kill(peer!);
    peerKilled = true;

    await expectOneDownAndExit(watcher, 8000);
    expect(gossipLeave).not.toHaveBeenCalled();
  }, 20_000);

  it("delivers once when both detectors fire", async () => {
    const { watcher } = await setup({ failureTimeoutMs: 1500, heartbeat: FAST_HEARTBEAT });
    const heartbeatFailed = vi.fn();
    const gossipLeave = vi.fn();
    (hub!.system as any).heartbeatManager.on("node_failed", heartbeatFailed);
    hub!.cluster.on("member_leave", gossipLeave);

    await kill(peer!);
    peerKilled = true;

    // Heartbeat first (~0.5 s), then the gossip timeout (~1.6 s).
    await vi.waitFor(
      () => {
        expect(heartbeatFailed).toHaveBeenCalledTimes(1);
        expect(gossipLeave).toHaveBeenCalledTimes(1);
      },
      { timeout: 8000, interval: 50 },
    );
    await sleep(200);
    expect(await watcher.call({ type: "downs" })).toBe(1);
    expect(await watcher.call({ type: "exits" })).toBe(1);
    expect(await watcher.call({ type: "reasons" })).toEqual(["killed", "killed"]);
  }, 20_000);

  it("closes remaining watches and links when the peer leaves without stopping its actors", async () => {
    const { watcher } = await setup({ failureTimeoutMs: 1000, heartbeat: SLOW_HEARTBEAT });

    await peer!.cluster.leave(1, 10);

    // Handled once the hub removes the leaving peer (after failureTimeoutMs).
    await vi.waitFor(
      async () => {
        expect(await watcher.call({ type: "downs" })).toBe(1);
        expect(await watcher.call({ type: "exits" })).toBe(1);
      },
      { timeout: 5000, interval: 50 },
    );
    expect(await watcher.call({ type: "reasons" })).toEqual(["normal", "normal"]);
  }, 20_000);

  it("reports a clean shutdown followed by a leave as a normal exit, once", async () => {
    const { watcher } = await setup({ failureTimeoutMs: 1000, heartbeat: FAST_HEARTBEAT });
    // A non-trapping actor linked to the peer's actor survives a normal exit.
    class PlainLinker extends Actor {
      handleCast(message: { target: ActorRef }): void {
        this.link(message.target);
      }
      handleCall(): string {
        return "alive";
      }
    }
    const remoteTarget = hub!.system.getRef(
      new ActorId("peer", [...(peer!.system as any).actors.keys()][0]),
    );
    const linker = hub!.system.spawn(PlainLinker);
    linker.cast({ target: remoteTarget });
    const linkersOf = () =>
      [...((peer!.system as any).remoteLinkers as Map<string, Set<unknown>>).values()][0]?.size;
    await vi.waitFor(() => expect(linkersOf()).toBe(2), {
      timeout: 3000,
      interval: 20,
    });
    const leaves = vi.fn();
    hub!.cluster.on("member_leave", leaves);

    // What System.shutdown() does: stop actors, then leave the cluster.
    await peer!.system.shutdown();
    peerKilled = true; // already shut down

    // The peer's shutdown itself notifies remote watchers and linkers.
    await vi.waitFor(
      async () => {
        expect(await watcher.call({ type: "downs" })).toBe(1);
        expect(await watcher.call({ type: "exits" })).toBe(1);
      },
      { timeout: 3000, interval: 20 },
    );
    expect((hub!.system as any).remoteWatches.size).toBe(0);
    expect((hub!.system as any).remoteLinks.size).toBe(0);
    expect(leaves).not.toHaveBeenCalled();

    // The later leave finds nothing left to close and delivers nothing again.
    await peer!.cluster.leave(1, 10);
    await vi.waitFor(() => expect(leaves.mock.calls.some(([, i]) => i?.removed)).toBe(true), {
      timeout: 5000,
      interval: 50,
    });
    await sleep(200);
    expect(await watcher.call({ type: "downs" })).toBe(1);
    expect(await watcher.call({ type: "exits" })).toBe(1);
    expect(await watcher.call({ type: "reasons" })).toEqual(["normal", "normal"]);
    expect(await linker.call("ping")).toBe("alive");
  }, 20_000);

  it("delivers shutdown notifications even when the transport disconnects right after", async () => {
    const { watcher } = await setup({ failureTimeoutMs: 20_000, heartbeat: SLOW_HEARTBEAT });

    // No leave and no grace period before the transport closes. (On
    // loopback the sends usually flush before close even with linger 0; the
    // dealer linger covers slower links.)
    await peer!.system.shutdown();
    await peer!.transport.disconnect();
    peerKilled = true;

    await vi.waitFor(
      async () => {
        expect(await watcher.call({ type: "downs" })).toBe(1);
        expect(await watcher.call({ type: "exits" })).toBe(1);
      },
      { timeout: 3000, interval: 20 },
    );
    expect(await watcher.call({ type: "reasons" })).toEqual(["normal", "normal"]);
  }, 20_000);
});
