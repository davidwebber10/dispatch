import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ApnsKeyError, createApnsKeyStore } from './apns-key.js';

const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PEM = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const GOOD = { keyId: 'ABC1234DEF', teamId: 'TEAM123456', bundleId: 'com.example.dispatch', key: PEM };
const RSA_PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const P384_PEM = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apns-key-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

it('set writes apns.json with mode 0600, and a new store reads the key back', () => {
  expect(createApnsKeyStore(dir).set(GOOD)).toEqual({ configured: true, keyId: 'ABC1234DEF', teamId: 'TEAM123456', bundleId: 'com.example.dispatch' });
  expect(fs.statSync(path.join(dir, 'apns.json')).mode & 0o777).toBe(0o600);
  expect(createApnsKeyStore(dir).get()).toEqual(GOOD);
  expect(fs.readdirSync(dir).filter((f) => f.startsWith('apns.json'))).toEqual(['apns.json']);   // no temp file stays
});

it('info never holds the key', () => {
  const s = createApnsKeyStore(dir);
  s.set(GOOD);
  expect(JSON.stringify(s.info())).not.toContain('PRIVATE KEY');
});

it.each([
  ['an RSA key', { ...GOOD, key: RSA_PEM }], ['a P-384 key', { ...GOOD, key: P384_PEM }], ['text that is no key', { ...GOOD, key: 'SECRET-TEXT' }],
  ['a short keyId', { ...GOOD, keyId: 'abc' }], ['no bundleId', { ...GOOD, bundleId: undefined }], ['no body', null],
  ['a key text over 8,192 characters', { ...GOOD, key: PEM + ' '.repeat(8_200) }], ['a lower-case teamId', { ...GOOD, teamId: 'team123456' }],
])('refuses %s with a fixed message and stores nothing', (_n, input) => {
  const s = createApnsKeyStore(dir);
  let err: unknown;
  try { s.set(input); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(ApnsKeyError);
  expect((err as Error).message).not.toMatch(/SECRET-TEXT|PRIVATE KEY/);
  expect(s.info()).toEqual({ configured: false });
  expect(fs.existsSync(path.join(dir, 'apns.json'))).toBe(false);
});

it('clear removes the file', () => {
  const s = createApnsKeyStore(dir);
  s.set(GOOD);
  s.clear();
  expect(s.get()).toBeNull();
  expect(fs.existsSync(path.join(dir, 'apns.json'))).toBe(false);
});

it('a refused set keeps the key that was saved before', () => {
  const s = createApnsKeyStore(dir);
  s.set(GOOD);
  expect(() => s.set({ ...GOOD, key: 'SECRET-TEXT' })).toThrow(ApnsKeyError);
  expect(s.get()).toEqual(GOOD);
});
