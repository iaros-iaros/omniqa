import { createHmac, timingSafeEqual } from "node:crypto";

/** Constant-time comparison of a shared secret or token header. */
export function secretMatches(expected: string, provided: string | undefined): boolean {
  if (provided === undefined) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** True when `provided` is `<prefix><hex HMAC-SHA256 of body>` for `secret`: GitHub's X-Hub-Signature-256. */
export function signatureMatches(secret: string, body: string, provided: string | undefined, prefix = "sha256="): boolean {
  return secretMatches(`${prefix}${createHmac("sha256", secret).update(body).digest("hex")}`, provided);
}
