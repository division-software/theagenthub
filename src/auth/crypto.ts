import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export function randomToken(prefix: string, bytes = 32): string {
  return prefix + randomBytes(bytes).toString("base64url");
}

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("base64url");
}

/** PKCE S256: BASE64URL(SHA256(verifier)) === challenge. Plain is not supported. */
export function verifyPkce(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  return safeEqual(sha256(verifier), challenge);
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Device-flow user codes: 8 letters from an alphabet without look-alikes, shown as XXXX-XXXX. */
export function userCode(): string {
  const alphabet = "BCDFGHJKLMNPQRSTVWXZ";
  const bytes = randomBytes(8);
  let s = "";
  for (let i = 0; i < 8; i++) s += alphabet[bytes[i]! % alphabet.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

export function normalizeUserCode(s: string): string {
  const c = s.toUpperCase().replace(/[^A-Z]/g, "");
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : "";
}

/**
 * Signed browser session cookie value: `<userId>.<expiryMs>.<issuedMs>.<hmac>`. Cookies from before sessions carried an
 * issue time, `<userId>.<expiryMs>.<hmac>`, still verify, with no issue time.
 */
export function signSession(userId: string, expiresAt: Date, secret: string, issuedAt?: Date): string {
  const body = issuedAt ? `${userId}.${expiresAt.getTime()}.${issuedAt.getTime()}` : `${userId}.${expiresAt.getTime()}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}

/** The user and, for a cookie that has one, the time it was issued; null if it's forged, malformed or expired. */
export function readSession(value: string, secret: string, now: Date): { userId: string; issuedAt?: number } | null {
  const parts = value.split(".");
  if (parts.length !== 3 && parts.length !== 4) return null;
  const mac = parts.pop()!;
  const [userId, exp, iat] = parts as [string, string, string | undefined];
  const expected = createHmac("sha256", secret).update(parts.join(".")).digest("base64url");
  if (!safeEqual(mac, expected)) return null;
  if (Number(exp) <= now.getTime()) return null;
  if (iat === undefined) return { userId };
  const issuedAt = Number(iat);
  return Number.isFinite(issuedAt) ? { userId, issuedAt } : null;
}

export function verifySession(value: string, secret: string, now: Date): string | null {
  return readSession(value, secret, now)?.userId ?? null;
}
