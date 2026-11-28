import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Seals code-host tokens at rest with AES-256-GCM. Format: `v1.<iv>.<tag>.<ciphertext>` (base64url).
 * The key comes from AGENTHUB_TOKEN_KEY: 32 random bytes, base64 encoded.
 */
export class Sealer {
  private readonly key: Buffer;

  constructor(keyBase64: string) {
    const key = Buffer.from(keyBase64, "base64");
    if (key.length !== 32) throw new Error("AGENTHUB_TOKEN_KEY must be 32 bytes, base64 encoded (openssl rand -base64 32)");
    this.key = key;
  }

  seal(plaintext: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const ct = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
    return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
  }

  open(sealed: string): string {
    const [v, iv, tag, ct] = sealed.split(".");
    if (v !== "v1" || !iv || !tag || ct === undefined) throw new Error("not a sealed value");
    const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64url"));
    d.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
  }
}
