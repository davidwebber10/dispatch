// The share wire protocol has ONE source of truth: services/lookwith/src/protocol.ts.
// The daemon keeps a byte-identical copy; this test fails when the two differ.
import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');

describe('share protocol copy', () => {
  test('packages/core/src/share/protocol.ts is byte-identical to services/lookwith/src/protocol.ts', () => {
    const source = fs.readFileSync(path.join(repo, 'services/lookwith/src/protocol.ts'));
    const copy = fs.readFileSync(path.join(here, 'protocol.ts'));
    expect(copy.equals(source)).toBe(true);
  });
});

describe('the frame kinds after the older-pages merge (Fable review M3)', () => {
  test('parseHostFrame accepts older-res, scroll, live and state (and still refuses an unknown kind)', async () => {
    const { parseHostFrame } = await import('./protocol.js');
    for (const f of [
      { t: 'older-res', vid: 'v1', rid: 'r1', ok: true, items: [], hasMore: false, next: 1 },
      { t: 'scroll', item: '12', fy: 0.5, bottom: false },
      { t: 'live', seq: 3, blocks: [] },
      { t: 'state', busy: true, compacting: false, retry: null, signedOut: false, question: false },
    ]) expect(parseHostFrame(JSON.stringify(f))).toMatchObject({ t: f.t });
    expect(parseHostFrame(JSON.stringify({ t: 'nope' }))).toBeNull();
  });

  test('a refused older page keeps its retry flag (Fable review M2)', async () => {
    const { cleanOlderAnswer } = await import('./protocol.js');
    expect(cleanOlderAnswer({ rid: 'r1', ok: false, error: 'busy', retry: true })).toEqual({ rid: 'r1', ok: false, error: 'busy', retry: true });
    expect(cleanOlderAnswer({ rid: 'r1', ok: false, error: 'no', retry: 'yes' })).toEqual({ rid: 'r1', ok: false, error: 'no' });
  });
});

describe('Fable L2: a frame type that names an Object.prototype key', () => {
  test('parseHostWire and parseViewerWire refuse it (no throw)', async () => {
    const { parseHostWire, parseViewerWire, sealSpec } = await import('./protocol.js');
    const e = { n: 1, iv: 'AAAAAAAAAAAAAAAA', ct: 'A'.repeat(24) };
    for (const t of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
      expect(() => parseHostWire(JSON.stringify({ t, e }))).not.toThrow();
      expect(parseHostWire(JSON.stringify({ t, e }))).toBeNull();
      expect(() => parseViewerWire(JSON.stringify({ t, e }))).not.toThrow();
      expect(parseViewerWire(JSON.stringify({ t, e }))).toBeNull();
      expect(sealSpec('h', t)).toBeUndefined();
      expect(sealSpec('v', t)).toBeUndefined();
    }
    expect(sealSpec('h', 'items')).toBeDefined();
    expect(sealSpec('v', 'prompt')).toBeDefined();
  });
});
