// Share ids, PINs and the owner secret (docs/superpowers/specs/2026-12-01-share-thread-design.md).
// The Mac makes the id and the PIN; the relay stores only the salted PIN hash.
import crypto from 'node:crypto';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** 12 characters of lowercase base32 (60 bits): the `<id>` of `https://<server>/<id>`. */
export function newShareId(): string {
  let s = '';
  for (const b of crypto.randomBytes(12)) s += BASE32[b & 31];
  return s;
}

/** 6 random digits. */
export function newPin(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

/** 16 random bytes as hex. */
export function newPinSalt(): string {
  return crypto.randomBytes(16).toString('hex');
}

/** Hex SHA-256 over (hex salt + pin): the relay's `hashPin` computes the same. */
export function hashPin(saltHex: string, pin: string): string {
  return crypto.createHash('sha256').update(saltHex + pin).digest('hex');
}

/** The relay's OWNER_SECRET: 32 random bytes as base64url. */
export function newOwnerSecret(): string {
  return crypto.randomBytes(32).toString('base64url');
}
