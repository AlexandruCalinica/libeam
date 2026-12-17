// src/registry_sync.ts

import { EventEmitter } from "node:events";
import { Transport, publishQuietly } from "./transport.js";
import { Cluster, MemberRestartInfo } from "./cluster.js";
import { VectorClock } from "./vector_clock.js";
import { Registry, ActorLocation } from "./registry.js";

/**
 * How long a departed node's names stay blocked. Relayed copies arrive within
 * a resync cycle (2 s) or a gossip failure timeout of the leave, so this only
 * bounds memory when node ids are never reused.
 */
export const DEPARTED_NODE_TTL_MS = 5 * 60_000;

export interface ActorRegistration {
  name: string;
  nodeId: string;
  actorId: string;
  generation: number;
  vectorClock: VectorClock;
}

export interface RegistryUpdate {
  type: "register" | "unregister";
  registration: ActorRegistration;
}

/**
 * RegistryGossip manages the distributed actor registry using eventual consistency.
 *
 * It uses:
 * - ZeroMQ PUB/SUB for fast registry update propagation
 * - Vector clocks for conflict resolution
 * - Automatic cleanup when nodes die
 *
 * Events:
 * - 'actor_registered': Emitted when a new actor is registered
 * - 'actor_unregistered': Emitted when an actor is unregistered
 * - 'actor_updated': Emitted when actor registration is updated (moved nodes, etc.)
 */
export class RegistrySync extends EventEmitter implements Registry {
  private localClock: VectorClock;
  private registrations = new Map<string, ActorRegistration>();
  private resyncTimers = new Set<ReturnType<typeof setTimeout>>();
  /**
   * Nodes that left and have not joined or restarted since, with the time they
   * left. Their names are dropped on leave; a copy re-published by a third
   * node (republishAll relays every known name) must not bring them back.
   * Entries expire after DEPARTED_NODE_TTL_MS.
   */
  private departedNodes = new Map<string, number>();
  /** Set by disconnect(): no more publishes, resyncs or membership handling. */
  private closed = false;

  constructor(
    private nodeId: string,
    private transport: Transport,
    private membership: Cluster,
  ) {
    super();
    this.localClock = new VectorClock();

    // Listen to membership changes to update transport peers and cleanup
    if (membership.on) {
      membership.on("member_join", this.handlePeerJoin.bind(this));
      membership.on("member_leave", this.handlePeerLeave.bind(this));
      membership.on("member_restart", this.handlePeerRestart.bind(this));
    }
  }

  async connect(): Promise<void> {
    // Subscribe to registry updates from all peers
    await this.transport.subscribe(
      "registry:updates",
      this.handleRegistryUpdate.bind(this),
    );

    // Update transport with current peers
    this.syncPeers();
  }

  async disconnect(): Promise<void> {
    // Transport will handle unsubscribing when disconnected
    this.closed = true;
    for (const timer of this.resyncTimers) clearTimeout(timer);
    this.resyncTimers.clear();
    this.registrations.clear();
    this.departedNodes.clear();
  }

  /**
   * Registers an actor name to its location.
   * This updates the local registry and broadcasts to all peers.
   * @param name The name of the actor
   * @param nodeId The ID of the node where the actor resides
   * @param actorId The actor's unique instance ID
   */
  async register(name: string, nodeId: string, actorId: string): Promise<void> {
    this.localClock.increment(this.nodeId);

    const registration: ActorRegistration = {
      name,
      nodeId,
      actorId,
      generation: Date.now(),
      vectorClock: this.localClock.clone(),
    };

    this.registrations.set(name, registration);

    // Publish to all peers
    this.publish({
      type: "register",
      registration: this.serializeRegistration(registration),
    });

    this.emit("actor_registered", registration);
  }

  /**
   * Re-publish all local registrations to PUB/SUB.
   * Used for anti-entropy when SUB connections may have been
   * established after the original registration was published.
   */
  republishAll(): void {
    for (const reg of this.registrations.values()) {
      this.publish({
        type: "register",
        registration: this.serializeRegistration(reg),
      });
    }
  }

  /**
   * Unregisters an actor name from the registry.
   * @param name The name of the actor to unregister
   */
  async unregister(name: string): Promise<void> {
    const existing = this.registrations.get(name);
    if (!existing) return;

    this.localClock.increment(this.nodeId);

    const update: RegistryUpdate = {
      type: "unregister",
      registration: {
        ...existing,
        vectorClock: this.localClock.clone(),
      },
    };

    this.registrations.delete(name);
    this.publish({
      type: "unregister",
      registration: this.serializeRegistration(update.registration),
    });

    this.emit("actor_unregistered", name);
  }

  /**
   * Looks up the location for a given actor name.
   * @param name The name of the actor
   * @returns The actor location, or null if not found
   */
  async lookup(name: string): Promise<ActorLocation | null> {
    const reg = this.registrations.get(name);
    if (!reg) return null;
    return { nodeId: reg.nodeId, actorId: reg.actorId };
  }

  /**
   * Gets all actor names registered to a specific node.
   * @param nodeId The ID of the node
   * @returns An array of actor names
   */
  async getNodeActors(nodeId: string): Promise<string[]> {
    const actors: string[] = [];
    for (const [name, reg] of this.registrations.entries()) {
      if (reg.nodeId === nodeId) {
        actors.push(name);
      }
    }
    return actors;
  }

  /**
   * Gets all registrations (for debugging/testing).
   */
  getAllRegistrations(): Map<string, ActorRegistration> {
    return new Map(this.registrations);
  }

  private handleRegistryUpdate(message: any): void {
    const update: RegistryUpdate = message;
    const registration = this.deserializeRegistration(update.registration);

    if (update.type !== "unregister" && this.hasDeparted(registration.nodeId)) {
      return;
    }

    if (update.type === "unregister") {
      // Remove from local registry
      const existing = this.registrations.get(registration.name);
      if (existing) {
        // Only remove if the incoming unregister is newer
        const cmp = registration.vectorClock.compare(existing.vectorClock);
        if (cmp === "after" || cmp === "concurrent") {
          this.registrations.delete(registration.name);
          this.localClock.merge(registration.vectorClock);
          this.emit("actor_unregistered", registration.name);
        }
      }
      return;
    }

    const existing = this.registrations.get(registration.name);

    if (!existing) {
      // New actor
      this.registrations.set(registration.name, registration);
      this.localClock.merge(registration.vectorClock);
      this.emit("actor_registered", registration);
      return;
    }

    // Same owning node: its registration timestamps are ordered by that
    // node's clock, while its vector-clock counter restarts from zero when
    // the node restarts. A newer registration from the same node wins.
    if (
      registration.nodeId === existing.nodeId &&
      registration.generation > existing.generation
    ) {
      this.registrations.set(registration.name, registration);
      this.localClock.merge(registration.vectorClock);
      this.emit("actor_updated", registration);
      return;
    }

    // Conflict resolution using vector clocks
    const cmp = registration.vectorClock.compare(existing.vectorClock);

    if (cmp === "after") {
      // Incoming is newer
      this.registrations.set(registration.name, registration);
      this.localClock.merge(registration.vectorClock);
      this.emit("actor_updated", registration);
    } else if (cmp === "concurrent") {
      // Tie-breaker: higher generation wins, then higher nodeId
      if (registration.generation > existing.generation) {
        this.registrations.set(registration.name, registration);
        this.localClock.merge(registration.vectorClock);
        this.emit("actor_updated", registration);
      } else if (
        registration.generation === existing.generation &&
        registration.nodeId > existing.nodeId
      ) {
        this.registrations.set(registration.name, registration);
        this.localClock.merge(registration.vectorClock);
        this.emit("actor_updated", registration);
      }
    }
    // If 'before', ignore (we have newer version)
  }

  private hasDeparted(nodeId: string): boolean {
    const leftAt = this.departedNodes.get(nodeId);
    if (leftAt === undefined) return false;
    if (Date.now() - leftAt < DEPARTED_NODE_TTL_MS) return true;
    this.departedNodes.delete(nodeId);
    return false;
  }

  private handlePeerLeave(nodeId: string): void {
    if (this.closed) return;
    const now = Date.now();
    for (const [id, leftAt] of this.departedNodes) {
      if (now - leftAt >= DEPARTED_NODE_TTL_MS) this.departedNodes.delete(id);
    }
    this.departedNodes.set(nodeId, now);
    // Cleanup all actors owned by dead node
    const actorsToRemove: string[] = [];

    for (const [name, reg] of this.registrations.entries()) {
      if (reg.nodeId === nodeId) {
        actorsToRemove.push(name);
      }
    }

    for (const name of actorsToRemove) {
      this.registrations.delete(name);
      this.emit("actor_unregistered", name);
    }

    this.syncPeers();
  }

  /**
   * A peer restarted (new gossip generation) without leaving. Drop the names
   * its previous incarnation registered and send our state to the new one,
   * which starts with an empty registry.
   */
  private handlePeerRestart(nodeId: string, info?: MemberRestartInfo): void {
    if (this.closed) return;
    this.departedNodes.delete(nodeId);
    for (const [name, reg] of Array.from(this.registrations.entries())) {
      if (reg.nodeId !== nodeId) continue;
      // Registrations the new incarnation already sent are newer than its
      // generation (both are timestamps from that node's clock): keep them.
      if (info && reg.generation >= info.generation) continue;
      this.registrations.delete(name);
      this.emit("actor_unregistered", name);
    }
    this.handlePeerJoin(nodeId);
  }

  private handlePeerJoin(nodeId: string): void {
    if (this.closed) return;
    this.departedNodes.delete(nodeId);
    this.syncPeers();

    // Anti-entropy: send full state to new peer.
    // Published immediately and after delays because ZeroMQ SUB connections
    // are asynchronous — the TCP handshake may not be complete when
    // syncPeers() returns, so initial publishes can be lost.
    this.republishAll();
    this.scheduleResync(500);
    this.scheduleResync(2000);
  }

  private publish(message: RegistryUpdate | { type: string; registration: any }): void {
    if (this.closed) return;
    // Failures (e.g. the transport closed during shutdown) are not fatal:
    // anti-entropy resends on the next membership change.
    publishQuietly(this.transport, "registry:updates", message);
  }

  private scheduleResync(delayMs: number): void {
    if (this.closed) return;
    const timer = setTimeout(() => {
      this.resyncTimers.delete(timer);
      this.republishAll();
    }, delayMs);
    timer.unref?.();
    this.resyncTimers.add(timer);
  }

   private syncPeers(): void {
     const peerList: Array<[string, string, string?]> = [];
     
     if (this.membership.getLivePeers) {
       const peers = this.membership.getLivePeers();
       for (const peer of peers) {
         if (peer.id !== this.nodeId) {
           // ClusterPeer may have address property (from DistributedCluster)
           const address = (peer as any).address;
           if (address) {
             peerList.push([peer.id, address, (peer as any).pubAddress]);
           }
         }
       }
     } else {
       const memberIds = this.membership.getMembers();
       for (const memberId of memberIds) {
         if (memberId !== this.nodeId) {
           // Without getLivePeers, we can't get addresses, so skip
           // This is a limitation of the base Cluster interface
         }
       }
     }
     
     if (peerList.length > 0) {
       this.transport.updatePeers(peerList);
     }
   }

  private serializeRegistration(reg: ActorRegistration): any {
    return {
      name: reg.name,
      nodeId: reg.nodeId,
      actorId: reg.actorId,
      generation: reg.generation,
      vectorClock: reg.vectorClock.toJSON(),
    };
  }

  private deserializeRegistration(data: any): ActorRegistration {
    return {
      name: data.name,
      nodeId: data.nodeId,
      actorId: data.actorId,
      generation: data.generation,
      vectorClock: VectorClock.fromJSON(data.vectorClock),
    };
  }
}
