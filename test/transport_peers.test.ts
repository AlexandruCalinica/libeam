// test/transport_peers.test.ts
//
// ZeroMQTransport.updatePeers takes the complete peer list. Partial lists,
// repeated lists and remove/re-add must keep the SUB socket delivering.

import { describe, it, expect, afterEach, vi } from "vitest";
import { ZeroMQTransport } from "../src";
import { freePortRanges } from "./fixtures/ports";

const TOPIC = "registry:updates";

describe("ZeroMQTransport.updatePeers", () => {
  const transports: ZeroMQTransport[] = [];

  afterEach(async () => {
    for (const t of transports) await t.disconnect().catch(() => {});
    transports.length = 0;
  });

  async function setup() {
    const [hubPort, aPort, bPort] = await freePortRanges(3);
    const make = async (nodeId: string, port: number) => {
      const t = new ZeroMQTransport({
        nodeId,
        rpcPort: port,
        pubPort: port + 1,
        bindAddress: "127.0.0.1",
      });
      await t.connect();
      transports.push(t);
      return t;
    };
    const hub = await make("hub", hubPort);
    const a = await make("a", aPort);
    const b = await make("b", bPort);
    const received: string[] = [];
    await a.subscribe(TOPIC, (msg) => received.push(msg.from));
    return {
      hub,
      a,
      b,
      received,
      hubPeer: ["hub", `tcp://127.0.0.1:${hubPort}`] as [string, string],
      bPeer: ["b", `tcp://127.0.0.1:${bPort}`] as [string, string],
    };
  }

  /** Publish from each sender until `received` has a message from all of them. */
  async function expectDelivery(received: string[], senders: ZeroMQTransport[]) {
    received.length = 0;
    await vi.waitFor(
      async () => {
        for (const s of senders) await s.publish(TOPIC, { from: s.getNodeId() });
        for (const s of senders) expect(received).toContain(s.getNodeId());
      },
      { timeout: 5000, interval: 100 },
    );
  }

  it("keeps delivering after partial, repeated and full peer lists", async () => {
    const { hub, a, b, received, hubPeer, bPeer } = await setup();
    // The sequence a node saw when a third node joined: each join passed
    // only the new peer, then a full list re-added the dropped one.
    a.updatePeers([hubPeer]);
    a.updatePeers([hubPeer]);
    a.updatePeers([bPeer]);
    a.updatePeers([hubPeer, bPeer]);
    await expectDelivery(received, [hub, b]);
  });

  it("stops receiving from a removed peer and resumes when it is re-added", async () => {
    const { hub, a, b, received, hubPeer, bPeer } = await setup();
    a.updatePeers([hubPeer, bPeer]);
    await expectDelivery(received, [hub, b]);

    a.updatePeers([hubPeer]);
    // Let any message b published before the removal drain.
    await new Promise((r) => setTimeout(r, 200));
    received.length = 0;
    for (let i = 0; i < 5; i++) {
      await b.publish(TOPIC, { from: "b" });
      await hub.publish(TOPIC, { from: "hub" });
      await new Promise((r) => setTimeout(r, 50));
    }
    await new Promise((r) => setTimeout(r, 200));
    expect(received).toContain("hub");
    expect(received).not.toContain("b");

    a.updatePeers([hubPeer, bPeer]);
    await expectDelivery(received, [hub, b]);
  });
});
