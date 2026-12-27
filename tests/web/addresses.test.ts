import { expect, it } from "vitest";
import { isPrivateName, isPublicAddress } from "@/lib/web/addresses";

it.each([
  ...["0.0.0.0", "10.1.2.3", "100.100.100.200", "127.0.0.1", "127.9.9.9"],
  ...["169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1"],
  ...["168.63.129.16", "198.18.0.1", "224.0.0.1", "255.255.255.255"],
  ...["::", "::1", "fc00::1", "fd12::1", "fe80::1", "fe80::1%en0", "ff02::1"],
  // IPv4 addresses inside IPv6 ones.
  ...["::ffff:127.0.0.1", "::ffff:8.8.8.8", "::127.0.0.1", "64:ff9b::7f00:1"],
  ...["2002:7f00:1::", "2001:0:7f00:1::", "2001:db8::1"],
  ...["", "nonsense", "1.2.3", "0177.0.0.1", "8.8.8.8.8"],
])("%j is not public", (address) => {
  expect(isPublicAddress(address)).toBe(false);
});

it.each(["8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111"])(
  "%s is public",
  (address) => expect(isPublicAddress(address)).toBe(true),
);

it("knows names that never leave the network", () => {
  for (const name of [
    ...["localhost", "app.localhost", "printer.local", "db", "metadata"],
    ...["metadata.google.internal", "x.internal"],
  ])
    expect(isPrivateName(name), name).toBe(true);
  for (const name of ["example.com", "mylocal.com", "internal.example.com"])
    expect(isPrivateName(name), name).toBe(false);
});
