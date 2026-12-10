/**
 * The APNs key (design 6.1): `<dataDir>/apns.json`, mode 0600. The owner pastes the key id, the team id,
 * the bundle id and the text of the .p8 file in Settings > Notifications.
 *
 * `info()` is what a route may answer: it never holds the key. An `ApnsKeyError` message is one of four
 * fixed texts and never holds the input.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ApnsKey } from './apns.js';

export const APNS_KEY_FILE = 'apns.json';
const KEY_TEXT_MAX = 8_192;

export interface ApnsKeyInfo { configured: boolean; keyId?: string; teamId?: string; bundleId?: string }

/** A refused key. The message is one of the four fixed texts of the plan (task 2). */
export class ApnsKeyError extends Error {}

export interface ApnsKeyStore {
  get(): ApnsKey | null;
  info(): ApnsKeyInfo;
  set(input: unknown): ApnsKeyInfo;
  clear(): void;
}

const ID_RE = /^[A-Z0-9]{10}$/;
const BUNDLE_RE = /^[A-Za-z0-9.-]{1,155}$/;

const MSG = {
  keyId: 'keyId must be 10 capital letters or digits.',
  teamId: 'teamId must be 10 capital letters or digits.',
  bundleId: 'bundleId is not a valid bundle identifier.',
  key: 'key is not an APNs .p8 key (an EC P-256 private key in PEM text).',
} as const;

function isP256Key(text: string): boolean {
  try {
    const k = crypto.createPrivateKey({ key: text, format: 'pem' });
    return k.asymmetricKeyType === 'ec' && k.asymmetricKeyDetails?.namedCurve === 'prime256v1';
  } catch {
    return false;
  }
}

/** The key of `input`, or an ApnsKeyError with a fixed message. */
function validate(input: unknown): ApnsKey {
  const o = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const { keyId, teamId, bundleId, key } = o;
  if (typeof keyId !== 'string' || !ID_RE.test(keyId)) throw new ApnsKeyError(MSG.keyId);
  if (typeof teamId !== 'string' || !ID_RE.test(teamId)) throw new ApnsKeyError(MSG.teamId);
  if (typeof bundleId !== 'string' || !BUNDLE_RE.test(bundleId)) throw new ApnsKeyError(MSG.bundleId);
  if (typeof key !== 'string' || key.length > KEY_TEXT_MAX || !isP256Key(key)) throw new ApnsKeyError(MSG.key);
  return { keyId, teamId, bundleId, key };
}

/** A stored file that a person edited by hand: read it only when it still holds a usable key. */
function parseStored(text: string): ApnsKey | null {
  try { return validate(JSON.parse(text)); } catch { return null; }
}

const infoOf = (k: ApnsKey | null): ApnsKeyInfo =>
  k ? { configured: true, keyId: k.keyId, teamId: k.teamId, bundleId: k.bundleId } : { configured: false };

export function createApnsKeyStore(dataDir: string): ApnsKeyStore {
  const file = path.join(dataDir, APNS_KEY_FILE);
  let cached: ApnsKey | null | undefined; // undefined: not read yet

  const read = (): ApnsKey | null => {
    if (cached !== undefined) return cached;
    try { cached = parseStored(fs.readFileSync(file, 'utf8')); } catch { cached = null; }
    return cached;
  };

  return {
    get: read,
    info: () => infoOf(read()),
    set(input) {
      const key = validate(input);
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      // As the access token: a 0600 temp file, then a rename, so the key is never readable by others.
      const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}`;
      try {
        fs.writeFileSync(tmp, JSON.stringify(key, null, 2) + '\n', { mode: 0o600 });
        fs.chmodSync(tmp, 0o600);
        fs.renameSync(tmp, file);
      } catch (err) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to remove */ }
        throw err;
      }
      cached = key;
      return infoOf(key);
    },
    clear() {
      try { fs.rmSync(file, { force: true }); } finally { cached = null; }
    },
  };
}
