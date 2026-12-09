import { describe, expect, it } from "vitest";
import { isPublicAddress } from "./ip-policy";

describe("isPublicAddress", () => {
  it.each([
    "0.0.0.0",
    "10.0.0.1",
    "100.64.0.1",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.8",
    "192.0.2.1",
    "192.168.1.1",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "64:ff9b::a00:1",
    "2001:db8::1",
    "2002:a00:1::1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "ff02::1",
  ])("blocks %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each([
    "1.1.1.1",
    "8.8.8.8",
    "93.184.216.34",
    "172.15.255.255",
    "172.32.0.1",
    "100.63.255.255",
    "2606:4700:4700::1111",
    "2a00:1450:4001::200e",
  ])("allows %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it.each(["", "localhost", "example.com", "999.1.1.1", "1.2.3"])(
    "rejects %j, which is not an IP address",
    (value) => {
      expect(isPublicAddress(value)).toBe(false);
    },
  );

  // Regression: a ::ffff:0:0/96 rule once blocked every IPv4 address, because
  // BlockList also matches plain IPv4 against IPv4-mapped IPv6 rules.
  it("allows a sample from every public /8", () => {
    const blockedFirstOctets = new Set([0, 10, 127]);
    for (let octet = 1; octet < 224; octet += 1) {
      if (blockedFirstOctets.has(octet)) continue;
      expect(isPublicAddress(`${octet}.1.2.3`), `${octet}.1.2.3`).toBe(true);
    }
  });
});
