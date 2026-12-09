import "server-only";
import { BlockList, isIP } from "node:net";

/**
 * Address ranges a server-side fetch must never reach: private networks,
 * loopback, link-local (incl. cloud metadata at 169.254.169.254), shared and
 * reserved space, multicast, and IPv6 forms that can embed an IPv4 address.
 */
const BLOCKED_IPV4: readonly [string, number][] = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, incl. broadcast
];

const BLOCKED_IPV6: readonly [string, number][] = [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["64:ff9b::", 96], // NAT64, can map to internal IPv4
  ["64:ff9b:1::", 48], // local-use NAT64
  ["100::", 64], // discard-only
  ["2001::", 23], // IETF protocol assignments, incl. Teredo
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4, embeds an IPv4 address
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
];

// IPv4-mapped IPv6 (::ffff:a.b.c.d) needs no rule of its own: BlockList
// checks it against the IPv4 rules above. A ::ffff:0:0/96 rule would also
// match every plain IPv4 address and block the whole IPv4 internet.
const blockList = new BlockList();
for (const [network, prefix] of BLOCKED_IPV4) {
  blockList.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of BLOCKED_IPV6) {
  blockList.addSubnet(network, prefix, "ipv6");
}

/** True only for a syntactically valid IP outside every blocked range. */
export function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 0) return false;
  return !blockList.check(address, version === 4 ? "ipv4" : "ipv6");
}
