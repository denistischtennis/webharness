import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";

export interface SecretBox {
  seal(value: string): string;
  open(value: string): string;
}

/** AES-GCM envelope encryption with a deployment key held outside PostgreSQL. */
export function secretBox(secret: string): SecretBox {
  if (Buffer.byteLength(secret) < 32) {
    throw new Error("WH_CREDENTIAL_KEY must contain at least 32 bytes.");
  }
  const key = createHash("sha256").update(secret).digest();
  return {
    seal(value) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      const ciphertext = Buffer.concat([
        cipher.update(value, "utf8"),
        cipher.final(),
      ]);
      return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString(
        "base64url",
      );
    },
    open(value) {
      const envelope = Buffer.from(value, "base64url");
      if (envelope.length < 28) throw new Error("Invalid provider credential.");
      const decipher = createDecipheriv(
        "aes-256-gcm",
        key,
        envelope.subarray(0, 12),
      );
      decipher.setAuthTag(envelope.subarray(12, 28));
      return Buffer.concat([
        decipher.update(envelope.subarray(28)),
        decipher.final(),
      ]).toString("utf8");
    },
  };
}
