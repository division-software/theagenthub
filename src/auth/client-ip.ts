import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";

const proxies = new BlockList();
for (const [net, prefix] of [
  ["127.0.0.0", 8],
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["169.254.0.0", 16],
] as const) proxies.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
] as const) proxies.addSubnet(net, prefix, "ipv6");

/** True for a loopback, private or link-local address: where a reverse proxy in front of the hub connects from. */
function isProxyPeer(address: string): boolean {
  const a = address.replace(/^::ffff:/i, "");
  const family = isIP(a);
  return family !== 0 && proxies.check(a, family === 4 ? "ipv4" : "ipv6");
}

/** Parses an IPv6 address into its eight 16-bit groups, or undefined if it isn't one. */
function ipv6Groups(address: string): number[] | undefined {
  let a = address.replace(/%.*$/, "");
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (dotted) {
    if (isIP(dotted[2]!) !== 4) return undefined;
    const b = dotted[2]!.split(".").map(Number);
    a = `${dotted[1]}${((b[0]! << 8) | b[1]!).toString(16)}:${((b[2]! << 8) | b[3]!).toString(16)}`;
  }
  const halves = a.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const parts = [...head, ...Array<string>(Math.max(0, fill)).fill("0"), ...tail];
  if (parts.length !== 8 || !parts.every((p) => /^[0-9a-f]{1,4}$/i.test(p))) return undefined;
  return parts.map((p) => parseInt(p, 16));
}

/**
 * The key an address is limited under: IPv4 as it is, IPv4-mapped IPv6 as the IPv4 address, and any other IPv6
 * address as its /64, since one subscriber is usually handed a whole /64 and could otherwise pick a fresh address
 * for every request.
 */
function limiterKey(address: string): string {
  if (isIP(address) !== 6) return address;
  const g = ipv6Groups(address);
  if (!g) return address;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64`;
}

/**
 * Who a request is from, for per-address limits (see `limiterKey` for how addresses are grouped). A connection from the public internet is the address it came from.
 * One from a loopback or private address is a reverse proxy on this host or network (Caddy, nginx, Docker, a platform
 * router), which passes the client on in `X-Forwarded-For`: the left-most entry is used, if it's an address. Behind a
 * proxy that appends to a header a client sent, that entry is the client's own claim, so the proxy should replace it.
 */
export function clientIp(req: Pick<IncomingMessage, "socket" | "headers">): string {
  const peer = req.socket.remoteAddress ?? "unknown";
  if (!isProxyPeer(peer)) return limiterKey(peer);
  const header = req.headers["x-forwarded-for"];
  const first = (Array.isArray(header) ? header[0] : header)?.split(",")[0]?.trim();
  return limiterKey(first && isIP(first) ? first : peer);
}
