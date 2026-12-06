import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;

/** Encode bytes to unpadded RFC 4648 Base32. */
export function encodeBase32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

/** Decode RFC 4648 Base32 (case-insensitive, ignores spaces/hyphens/padding). */
export function decodeBase32(input: string): Buffer {
  const cleaned = input.toUpperCase().replace(/[\s=-]+/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of cleaned) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) throw new Error("Invalid Base32 character");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** Generate a 160-bit Base32 TOTP secret. */
export function generateTotpSecret(): string {
  return encodeBase32(randomBytes(20));
}

/** Build an otpauth:// URI compatible with standard authenticator apps. */
export function buildOtpAuthUri(params: { secret: string; email: string; issuer?: string }): string {
  const issuer = params.issuer ?? "kaiju";
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(params.email)}`;
  const query = new URLSearchParams({
    secret: params.secret,
    issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${query.toString()}`;
}

/** Compute an RFC 6238 6-digit TOTP code for a given counter step. */
export function computeTotpCode(secret: string, counter: number): string {
  const key = decodeBase32(secret);
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", key).update(buffer).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  const otp = binary % 10 ** TOTP_DIGITS;
  return String(otp).padStart(TOTP_DIGITS, "0");
}

/** Verify a 6-digit TOTP code within +/- `window` 30-second steps. */
export function verifyTotpCode(
  secret: string,
  code: string,
  options: { window?: number; nowMs?: number } = {},
): boolean {
  const normalized = code.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(normalized)) return false;
  const window = options.window ?? 1;
  const nowMs = options.nowMs ?? Date.now();
  const currentCounter = Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
  const actualBuf = Buffer.from(normalized, "utf8");
  for (let delta = -window; delta <= window; delta++) {
    const candidate = computeTotpCode(secret, currentCounter + delta);
    const candidateBuf = Buffer.from(candidate, "utf8");
    if (timingSafeEqual(actualBuf, candidateBuf)) {
      return true;
    }
  }
  return false;
}
