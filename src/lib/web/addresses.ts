import "server-only";
/**
 * Keeps web_fetch on the public internet.
 *
 * Adapted from open-instinct packages/core/src/net-guard.ts at
 * 2e5e71b72622d1262e212da7deb0e785bd95facd (MIT). Changes:
 * - IPv6 is allowed only from the global range, minus the parts that can carry an IPv4 address
 *   or lead back inside. Upstream listed ranges to refuse and missed some, such as 6to4.
 * - The caller connects to the address checked here. Upstream looked the name up a second
 *   time, so a host could answer differently (DNS rebinding).
 */
import { BlockList, isIP } from "node:net";

const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // this network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // shared address space, and Alibaba's metadata service
  ["127.0.0.0", 8], // this machine
  ["168.63.129.16", 32], // Azure's own service address
  ["169.254.0.0", 16], // link-local, and most clouds' metadata service
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relays
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and broadcast
] as const)
  blocked.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["2001::", 23], // protocol assignments, including Teredo
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4, which wraps an IPv4 address
  ["3fff::", 20], // documentation
] as const)
  blocked.addSubnet(network, prefix, "ipv6");

const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");

/** Whether an address belongs to the public internet. Anything unreadable doesn't. */
export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !blocked.check(address, "ipv4");
    case 6:
      return global6.check(address, "ipv6") && !blocked.check(address, "ipv6");
    default:
      return false;
  }
}

/** Names that always mean this machine, a private network or a cloud's metadata service. */
const PRIVATE_NAMES =
  /(^|\.)(localhost|local|internal|metadata|instance-data)$/;

export function isPrivateName(hostname: string): boolean {
  return PRIVATE_NAMES.test(hostname) || !/[.:]/.test(hostname);
}
