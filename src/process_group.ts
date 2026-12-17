import { Transport } from "./transport.js";
import { Cluster } from "./cluster.js";
import { createLogger, Logger } from "./logger.js";

export interface GroupMember {
  nodeId: string;
  actorId: string;
  name?: string;
}

interface ProcessGroupUpdate {
  type: "join" | "leave";
  group: string;
  member: GroupMember;
}

/** Asks `nodeId` to re-send its own group members (sent after it restarts). */
interface ProcessGroupSyncRequest {
  type: "sync";
  nodeId: string;
}

export class ProcessGroupManager {
  private readonly groups = new Map<string, Map<string, GroupMember>>();
  private readonly log: Logger;
  private readonly resyncTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    private readonly nodeId: string,
    private readonly transport: Transport,
    cluster: Cluster,
  ) {
    this.log = createLogger("ProcessGroupManager", nodeId);

    if (cluster.on) {
      cluster.on("member_leave", this.handlePeerLeave.bind(this));
      cluster.on("member_join", this.handlePeerJoin.bind(this));
      cluster.on("member_restart", this.handlePeerRestart.bind(this));
    }
  }

  async connect(): Promise<void> {
    await this.transport.subscribe("pg:updates", this.handleUpdate.bind(this));
  }

  async disconnect(): Promise<void> {
    for (const timer of this.resyncTimers) clearTimeout(timer);
    this.resyncTimers.clear();
    this.groups.clear();
  }

  join(group: string, member: GroupMember): void {
    let members = this.groups.get(group);
    if (!members) {
      members = new Map();
      this.groups.set(group, members);
    }
    members.set(member.actorId, member);

    this.transport.publish("pg:updates", {
      type: "join",
      group,
      member,
    } satisfies ProcessGroupUpdate);

    this.log.debug("Actor joined group", { group, actorId: member.actorId });
  }

  leave(group: string, actorId: string): void {
    const members = this.groups.get(group);
    if (!members) return;

    const member = members.get(actorId);
    if (!member) return;

    members.delete(actorId);
    if (members.size === 0) {
      this.groups.delete(group);
    }

    this.transport.publish("pg:updates", {
      type: "leave",
      group,
      member,
    } satisfies ProcessGroupUpdate);

    this.log.debug("Actor left group", { group, actorId });
  }

  leaveAll(actorId: string): void {
    for (const [group, members] of this.groups) {
      const member = members.get(actorId);
      if (member) {
        members.delete(actorId);
        if (members.size === 0) {
          this.groups.delete(group);
        }
        this.transport.publish("pg:updates", {
          type: "leave",
          group,
          member,
        } satisfies ProcessGroupUpdate);
      }
    }
  }

  getMembers(group: string): GroupMember[] {
    const members = this.groups.get(group);
    if (!members) return [];
    return Array.from(members.values());
  }

  getGroups(): string[] {
    return Array.from(this.groups.keys());
  }

  private handleUpdate(message: any): void {
    if (message?.type === "sync") {
      const request = message as ProcessGroupSyncRequest;
      if (request.nodeId === this.nodeId) this.republishLocal();
      return;
    }

    const update = message as ProcessGroupUpdate;

    if (update.type === "join") {
      if (update.member.nodeId === this.nodeId) return;

      let members = this.groups.get(update.group);
      if (!members) {
        members = new Map();
        this.groups.set(update.group, members);
      }
      members.set(update.member.actorId, update.member);
      this.log.debug("Remote actor joined group", {
        group: update.group,
        actorId: update.member.actorId,
        nodeId: update.member.nodeId,
      });
    } else if (update.type === "leave") {
      if (update.member.nodeId === this.nodeId) return;

      const members = this.groups.get(update.group);
      if (members) {
        members.delete(update.member.actorId);
        if (members.size === 0) {
          this.groups.delete(update.group);
        }
      }
    }
  }

  /**
   * A peer restarted (new gossip generation) without leaving. Its previous
   * incarnation's members are gone, and the new incarnation starts with no
   * view of the groups. Drop its old members, send ours, and ask it to send
   * its own (it may already have published some before we dropped them).
   * Repeated after delays because PUB/SUB connections are set up
   * asynchronously and early publishes can be lost.
   */
  private handlePeerRestart(nodeId: string): void {
    this.handlePeerLeave(nodeId);
    const resync = () => {
      this.republishLocal();
      this.transport.publish("pg:updates", {
        type: "sync",
        nodeId,
      } satisfies ProcessGroupSyncRequest);
    };
    this.repeatWithBackoff(resync);
  }

  /**
   * Runs `fn` now and again after 500 ms and 2 s: PUB/SUB connections are
   * set up asynchronously, so publishes made right after a membership change
   * can be lost.
   */
  private repeatWithBackoff(fn: () => void): void {
    fn();
    for (const delayMs of [500, 2000]) {
      const timer = setTimeout(() => {
        this.resyncTimers.delete(timer);
        fn();
      }, delayMs);
      timer.unref?.();
      this.resyncTimers.add(timer);
    }
  }

  private handlePeerLeave(nodeId: string): void {
    for (const [group, members] of this.groups) {
      const toRemove: string[] = [];
      for (const [actorId, member] of members) {
        if (member.nodeId === nodeId) {
          toRemove.push(actorId);
        }
      }
      for (const actorId of toRemove) {
        members.delete(actorId);
      }
      if (members.size === 0) {
        this.groups.delete(group);
      }
    }
    this.log.debug("Cleaned up groups for departed node", { nodeId });
  }

  /** Send our members to the new peer (repeated: see repeatWithBackoff). */
  private handlePeerJoin(_nodeId: string): void {
    this.repeatWithBackoff(() => this.republishLocal());
  }

  /** Re-sends a join for every local member of every group. */
  private republishLocal(): void {
    for (const [group, members] of this.groups) {
      for (const member of members.values()) {
        if (member.nodeId === this.nodeId) {
          this.transport.publish("pg:updates", {
            type: "join",
            group,
            member,
          } satisfies ProcessGroupUpdate);
        }
      }
    }
  }
}
