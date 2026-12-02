// Share ids, PINs and the owner secret (docs/superpowers/specs/2026-12-01-share-thread-design.md).
// The Mac makes the id and the PIN; the relay stores only the salted PIN hash.
import crypto from 'node:crypto';
import { PIN_ALPHABET, PIN_LENGTH, normalizePin } from './protocol.js';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** 12 characters of lowercase base32 (60 bits): the `<id>` of `https://<server>/<id>`. */
export function newShareId(): string {
  let s = '';
  for (const b of crypto.randomBytes(12)) s += BASE32[b & 31];
  return s;
}

/** 8 characters of PIN_ALPHABET (letters and digits, no look-alikes), each from crypto.randomInt. Shown as XXXX-XXXX. */
export function newPin(): string {
  let s = '';
  for (let i = 0; i < PIN_LENGTH; i++) s += PIN_ALPHABET[crypto.randomInt(0, PIN_ALPHABET.length)];
  return s;
}

/** 16 random bytes as hex. */
export function newPinSalt(): string {
  return crypto.randomBytes(16).toString('hex');
}

/** Hex SHA-256 over (hex salt + normalized pin): the relay's `hashPin` computes the same. */
export function hashPin(saltHex: string, pin: string): string {
  return crypto.createHash('sha256').update(saltHex + normalizePin(pin)).digest('hex');
}

/** The relay's OWNER_SECRET: 32 random bytes as base64url. */
export function newOwnerSecret(): string {
  return crypto.randomBytes(32).toString('base64url');
}
