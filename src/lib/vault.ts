import "server-only";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { requireEnv } from "@/lib/env";

/** Never includes the secret or the key, so it is safe to log. */
export class VaultError extends Error {
  override readonly name = "VaultError";
}

/**
 * Encrypts secrets before they reach the database, with AES-256-GCM.
 *
 * `boundTo` says what the secret is for, such as `webhook:<agent id>`. It isn't stored, and
 * decrypting needs the same value, so a ciphertext copied to another row is useless.
 */
export interface Vault {
  encrypt(secret: string, boundTo: string): string;
  decrypt(stored: string, boundTo: string): string;
}

export function createVault(key: Buffer, keyId: string): Vault {
  if (key.length !== 32) throw new VaultError("The key must be 32 bytes.");
  if (!/^[A-Za-z0-9_-]+$/.test(keyId))
    throw new VaultError("The key ID may hold only letters, digits, - and _.");
  return {
    encrypt(secret, boundTo) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(boundTo));
      const body = Buffer.concat([
        cipher.update(secret, "utf8"),
        cipher.final(),
      ]);
      const parts = [iv, cipher.getAuthTag(), body];
      return ["v1", keyId, ...parts.map((p) => p.toString("base64url"))].join(
        ".",
      );
    },
    decrypt(stored, boundTo) {
      const [version, storedKeyId, iv, tag, body, ...rest] = stored.split(".");
      if (version !== "v1" || !iv || !tag || body === undefined || rest.length)
        throw new VaultError("Unknown ciphertext format.");
      if (storedKeyId !== keyId)
        throw new VaultError("The secret was encrypted with another key.");
      try {
        const decipher = createDecipheriv(
          "aes-256-gcm",
          key,
          Buffer.from(iv, "base64url"),
          { authTagLength: 16 },
        );
        decipher.setAAD(Buffer.from(boundTo));
        decipher.setAuthTag(Buffer.from(tag, "base64url"));
        return Buffer.concat([
          decipher.update(Buffer.from(body, "base64url")),
          decipher.final(),
        ]).toString("utf8");
      } catch {
        throw new VaultError("The secret could not be decrypted.");
      }
    },
  };
}

export function vaultFromEnv(): Vault {
  return createVault(
    Buffer.from(requireEnv("CREDENTIAL_ENCRYPTION_KEY"), "base64"),
    requireEnv("CREDENTIAL_ENCRYPTION_KEY_ID"),
  );
}
