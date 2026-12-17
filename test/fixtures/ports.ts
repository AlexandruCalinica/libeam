// Port helpers for tests that start real createSystem nodes.

import * as net from "net";
import * as dgram from "dgram";

export function isFreeTcp(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

export function isFreeUdp(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    socket.once("error", () => resolve(false));
    socket.bind(port, "127.0.0.1", () => socket.close(() => resolve(true)));
  });
}

/** Whether rpc (base), pub (base+1) and gossip (base+2, UDP) are all free. */
export async function isFreeRange(base: number): Promise<boolean> {
  return (
    (await isFreeTcp(base)) &&
    (await isFreeTcp(base + 1)) &&
    (await isFreeUdp(base + 2))
  );
}

/**
 * A base port with rpc (base), pub (base+1) and gossip (base+2, UDP) free:
 * createSystem's single-`port` layout. Chosen below Linux's default
 * ephemeral range (32768+) so it can't collide with port-0 allocations made
 * by other tests running in parallel. Ranges in `avoid` are not reused.
 */
export async function freePortRange(avoid: number[] = []): Promise<number> {
  for (let i = 0; i < 50; i++) {
    const base = 20_000 + Math.floor(Math.random() * 12_000);
    if (avoid.some((other) => Math.abs(other - base) < 3)) continue;
    if (await isFreeRange(base)) return base;
  }
  throw new Error("no free port range");
}

/** Distinct, non-overlapping free port ranges. */
export async function freePortRanges(count: number): Promise<number[]> {
  const bases: number[] = [];
  while (bases.length < count) bases.push(await freePortRange(bases));
  return bases;
}
