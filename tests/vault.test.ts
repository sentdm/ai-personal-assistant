import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createVault, VaultError } from "@/lib/vault";

const vault = createVault(randomBytes(32), "k1");

describe("vault", () => {
  it("returns the secret and never repeats a ciphertext", () => {
    const stored = vault.encrypt("whsec_abc", "webhook:a1");
    expect(stored).not.toContain("whsec_abc");
    expect(vault.encrypt("whsec_abc", "webhook:a1")).not.toBe(stored);
    expect(vault.decrypt(stored, "webhook:a1")).toBe("whsec_abc");
  });

  it("refuses a ciphertext moved to another row, changed or cut short", () => {
    const stored = vault.encrypt("whsec_abc", "webhook:a1");
    const parts = stored.split(".");
    const flipped = [...parts.slice(0, 4), `A${parts[4]!.slice(1)}x`].join(".");
    const shortTag = [
      ...parts.slice(0, 3),
      parts[3]!.slice(0, 6),
      parts[4],
    ].join(".");
    expect(() => vault.decrypt(stored, "webhook:a2")).toThrow(VaultError);
    for (const bad of [flipped, shortTag, "", "v1.k1", `${stored}.x`])
      expect(() => vault.decrypt(bad, "webhook:a1")).toThrow(VaultError);
  });

  it("refuses another key and a weak one", () => {
    const stored = vault.encrypt("s", "x");
    expect(() =>
      createVault(randomBytes(32), "k2").decrypt(stored, "x"),
    ).toThrow(/another key/);
    expect(() => createVault(randomBytes(16), "k1")).toThrow(VaultError);
  });
});
