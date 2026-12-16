// src/cluster.ts

import { EventEmitter } from "node:events";

/**
 * Peer information returned by getLivePeers.
 */
export interface ClusterPeer {
  id: string;
  status?: string;
}

/**
 * Optional second argument of a cluster's `member_leave` event. The first
 * argument is always the node id.
 */
export interface MemberLeaveInfo {
  /** "left" for a graceful leave, "failed" when the node stopped responding. */
  reason: "left" | "failed";
  /** Generation (incarnation) of the node that left, when known. */
  generation?: number;
  /**
   * False when a node has only announced that it is leaving (it may still be
   * stopping its actors); true or absent once it is gone from membership.
   */
  removed?: boolean;
}

/**
 * Second argument of a cluster's `member_restart` event, emitted when a known
 * node reappears with a new generation: its previous incarnation is gone.
 */
export interface MemberRestartInfo {
  generation: number;
  previousGeneration: number;
}

/**
 * Interface for cluster membership management.
 * Implementations track which nodes are alive in the cluster.
 */
export interface Cluster {
  /**
   * This node's unique identifier.
   */
  readonly nodeId: string;

  /**
   * Gets the list of all known member node IDs (including self).
   */
  getMembers(): string[];

  /**
   * Gets detailed information about live peers (including self).
   * Returns array of peer objects with at least { id, status? }.
   */
  getLivePeers?(): ClusterPeer[];

  getMembersByRole?(role: string): string[];

  /**
   * Membership events. The ActorSystem listens to:
   * - `member_join(nodeId)`, `member_update(nodeId)`: the node is alive.
   * - `member_leave(nodeId, info?: MemberLeaveInfo)`: the node failed or left.
   *   On a failure, watchers, links and remote children on it are notified;
   *   on a graceful leave (once removed), remaining watches and links are.
   * - `member_restart(nodeId, info: MemberRestartInfo)`: the node restarted
   *   with a new generation; its previous incarnation is treated as failed.
   */
  on?(event: string, listener: (...args: any[]) => void): this;

  removeListener?(event: string, listener: (...args: any[]) => void): this;
}
