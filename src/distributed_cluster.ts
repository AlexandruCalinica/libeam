// src/distributed_cluster.ts

import { EventEmitter } from "node:events";
import { GossipProtocol, PeerState } from "./gossip_protocol.js";
import { Cluster, MemberLeaveInfo, MemberRestartInfo } from "./cluster.js";
import { HealthCheckable, ComponentHealth } from "./health.js";
import { telemetry, TelemetryEvents } from "./telemetry.js";

/**
 * A wrapper around the GossipProtocol that provides a cluster interface
 * compatible with the ActorSystem.
 */
export class DistributedCluster
  extends EventEmitter
  implements Cluster, HealthCheckable
{
  public readonly nodeId: string;
  private gossipProtocol: GossipProtocol;

  constructor(gossipProtocol: GossipProtocol) {
    super();
    this.gossipProtocol = gossipProtocol;
    this.nodeId = gossipProtocol.getNodeId(); // Assuming GossipProtocol has a way to get its own ID

    // Re-emit events from gossip protocol
    this.gossipProtocol.on("member_join", (peer: PeerState) => {
      this.emit("member_join", peer.id);
      telemetry.execute(TelemetryEvents.cluster.join, {}, { peer_id: peer.id, node_id: this.nodeId });
    });
    // member_leave keeps the node id as its first argument (existing
    // listeners key on it) and adds details as a second argument: "left" for a
    // graceful leave, "failed" for a gossip failure timeout, and whether the
    // node has been removed from membership yet. A graceful leave is reported
    // twice: when the node announces it (removed: false) and when it is
    // removed after the failure timeout (removed: true).
    this.gossipProtocol.on("member_leave", (peer: PeerState, removed?: boolean) => {
      const info: MemberLeaveInfo = {
        reason: peer.status === "leaving" ? "left" : "failed",
        generation: peer.generation,
        removed: removed !== false,
      };
      this.emit("member_leave", peer.id, info);
      telemetry.execute(TelemetryEvents.cluster.leave, {}, { peer_id: peer.id, node_id: this.nodeId });
    });
    // A known node came back with a new generation: it restarted, and its
    // previous incarnation (with all its actors) is gone.
    this.gossipProtocol.on("member_restart", (peer: PeerState, previousGeneration: number) => {
      const info: MemberRestartInfo = { generation: peer.generation, previousGeneration };
      this.emit("member_restart", peer.id, info);
    });
    // The node's gossip heartbeat advanced: it is alive. Lets the actor system
    // and heartbeat recover from a false failure report.
    this.gossipProtocol.on("member_update", (peer: PeerState) => {
      if (peer.status !== "leaving") this.emit("member_update", peer.id);
    });
  }

  async start(): Promise<void> {
    await this.gossipProtocol.start();
  }

  async stop(): Promise<void> {
    await this.gossipProtocol.stop();
  }

  /**
   * Gracefully leaves the cluster by notifying peers before stopping.
   * Prefer this over stop() for graceful shutdown.
   * @param broadcastCount Number of times to broadcast leave message. Default: 3
   * @param intervalMs Interval between broadcasts in ms. Default: 100
   */
  async leave(broadcastCount = 3, intervalMs = 100): Promise<void> {
    await this.gossipProtocol.leave(broadcastCount, intervalMs);
  }

  /**
   * Returns true if this node is in the process of leaving the cluster.
   */
  isLeaving(): boolean {
    return this.gossipProtocol.isLeaving();
  }

  getMembers(): string[] {
    return this.gossipProtocol.getLivePeers().map((p) => p.id);
  }

  getLivePeers(): PeerState[] {
    return this.gossipProtocol.getLivePeers();
  }

  getPeerState(nodeId: string): PeerState | undefined {
    return this.gossipProtocol.getLivePeers().find((p) => p.id === nodeId);
  }

  getMembersByRole(role: string): string[] {
    return this.gossipProtocol
      .getLivePeers()
      .filter((p) => p.roles?.includes(role))
      .map((p) => p.id);
  }

  /**
   * Sets custom metadata for this node, propagated via gossip.
   */
  setMetadata(key: string, value: string): void {
    this.gossipProtocol.setMetadata(key, value);
  }

  /**
   * Gets a metadata value for a specific node.
   */
  getMetadata(nodeId: string, key: string): string | undefined {
    return this.gossipProtocol.getPeerMetadata(nodeId, key);
  }

  /**
   * Returns health status of the cluster.
   */
  getHealth(): ComponentHealth {
    const livePeers = this.gossipProtocol.getLivePeers();
    const peerCount = livePeers.length;
    const isLeaving = this.gossipProtocol.isLeaving();

    if (isLeaving) {
      return {
        name: "Cluster",
        status: "degraded",
        message: "Node is leaving the cluster",
        details: { peerCount, isLeaving },
      };
    }

    // Single node is healthy but potentially degraded if we expect more peers
    if (peerCount === 1) {
      return {
        name: "Cluster",
        status: "healthy",
        message: "Single node cluster",
        details: {
          peerCount,
          peers: livePeers.map((p) => p.id),
        },
      };
    }

    return {
      name: "Cluster",
      status: "healthy",
      message: `Connected to ${peerCount - 1} peer(s)`,
      details: {
        peerCount,
        peers: livePeers.map((p) => p.id),
      },
    };
  }
}
