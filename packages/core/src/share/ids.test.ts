import { describe, expect, test } from 'vitest';
import crypto from 'node:crypto';
import { PIN_ALPHABET, SHARE_ID_RE, isValidPin } from './protocol.js';
import { hashPin, newOwnerSecret, newPin, newPinSalt, newShareId } from './ids.js';

describe('share ids and PINs', () => {
  test('a share id is 12 characters of lowercase base32, and two ids differ', () => {
    const ids = new Set(Array.from({ length: 200 }, () => newShareId()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(SHARE_ID_RE);
  });

  test('a PIN is 8 characters of PIN_ALPHABET, and every character turns up', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) { const p = newPin(); expect(isValidPin(p)).toBe(true); for (const c of p) seen.add(c); }
    expect(seen.size).toBe(PIN_ALPHABET.length);
  });

  test('the PIN salt is 16 random bytes as hex', () => {
    const a = newPinSalt();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(newPinSalt()).not.toBe(a);
  });

  test('the PIN hash is hex SHA-256 over salt + pin (the relay checks the same)', () => {
    const salt = '00112233445566778899aabbccddeeff';
    const want = crypto.createHash('sha256').update(salt + '012345').digest('hex');
    expect(hashPin(salt, '012345')).toBe(want);
    expect(hashPin(salt, '012345')).toMatch(/^[0-9a-f]{64}$/);
    // The PIN as a viewer types it (dashes, lower case) hashes the same as the raw 8 characters.
    expect(hashPin(salt, 'abcd-efgh')).toBe(crypto.createHash('sha256').update(salt + 'ABCDEFGH').digest('hex'));
  });

  test('the owner secret is 32 random bytes as base64url (43 characters)', () => {
    const s = newOwnerSecret();
    expect(s).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newOwnerSecret()).not.toBe(s);
  });
});
