// Protocol 2 (end-to-end encryption, Fable review items 6-10): the wire rules every side shares. The relay
// never decrypts; it checks the routing fields and the sizes, and forwards the sealed part as it came.
import { describe, expect, it } from 'vitest';
import {
  E2E, PROTOCOL_VERSION, ReplayGuard, SEALED_HOST, SEALED_VIEWER, aadOf, isSealed, isShareKey, nextCounter, padPlain,
  parseHostWire, parseViewerWire, slotOf,
} from '../src/protocol';

const e = { n: 1_700_000_000_000_000, iv: 'AAAAAAAAAAAAAAAA', ct: 'A'.repeat(108) };

describe('protocol 2', () => {
  it('is version 2', () => { expect(PROTOCOL_VERSION).toBe(2); });

  it('a sealed part: a counter, a 12-byte IV and base64 ciphertext; nothing else', () => {
    expect(isSealed(e)).toBe(true);
    expect(isSealed({ ...e, n: -1 })).toBe(false);
    expect(isSealed({ ...e, n: 1.5 })).toBe(false);
    expect(isSealed({ ...e, iv: 'AAAA' })).toBe(false);
    expect(isSealed({ ...e, ct: 'not base64!' })).toBe(false);
    expect(isSealed({ ...e, ct: '' })).toBe(false);
    expect(isSealed(null)).toBe(false);
  });

  it('a share key is 32 bytes in base64url (43 characters)', () => {
    expect(isShareKey('A'.repeat(43))).toBe(true);
    expect(isShareKey('A'.repeat(42))).toBe(false);
    expect(isShareKey('A'.repeat(42) + '=')).toBe(false);
    expect(E2E.keyBytes).toBe(32);
    expect(E2E.ivBytes).toBe(12);
  });

  it('pads a plaintext with spaces to a multiple of 64 UTF-8 bytes (JSON still parses)', () => {
    for (const s of ['{}', '{"text":"é"}', 'x'.repeat(64), 'x'.repeat(65)]) {
      const p = padPlain(s);
      expect(new TextEncoder().encode(p).length % 64).toBe(0);
      expect(p.trimEnd()).toBe(s);
    }
    expect(JSON.parse(padPlain('{"a":1}'))).toEqual({ a: 1 });
  });

  it('the AAD binds the version, share, direction, type, counter and routing fields, unambiguously', () => {
    const a = aadOf('abcdefghjkmn', 'h', 'older-res', 5, ['v1', 'r1']);
    expect(a).toBe(JSON.stringify(['lookwith/2', 'abcdefghjkmn', 'h', 'older-res', 5, 'v1', 'r1']));
    expect(aadOf('abcdefghjkmn', 'v', 'prompt', 5, ['v1', undefined])).toBe(JSON.stringify(['lookwith/2', 'abcdefghjkmn', 'v', 'prompt', 5, 'v1', null]));
    expect(aadOf('x', 'h', 'a|b', 1, [])).not.toBe(aadOf('x', 'h', 'a', 1, ['b']));
  });

  it('a counter only goes up, and starts at the clock in microseconds', () => {
    expect(nextCounter(0, 1000)).toBe(1_000_000);
    expect(nextCounter(2_000_000, 1000)).toBe(2_000_001);
  });

  it('every content frame is sealed; routing fields stay plain', () => {
    expect(Object.keys(SEALED_HOST).sort()).toEqual(['draft', 'files-res', 'items', 'live', 'meta', 'older-res', 'prompt-state', 'pty', 'snapshot', 'tab'].sort());
    expect(Object.keys(SEALED_VIEWER).sort()).toEqual(['draft', 'edit-prompt', 'files', 'prompt'].sort());
    expect(SEALED_HOST['older-res'].plain).toEqual(['vid', 'rid']);
    expect(SEALED_VIEWER.prompt.aad).toEqual(['vid', 'imageId']);
    expect(slotOf('h', { t: 'tab', tab: 'files' })).toBe('tab:files');
    expect(slotOf('h', { t: 'items' })).toBe('stream');
  });
});

describe('parseHostWire (the room)', () => {
  const ok = (f: unknown) => parseHostWire(JSON.stringify(f));
  it('refuses every plain content frame (no plain items, snapshot, live, tab, answers, drafts, prompt reasons)', () => {
    for (const f of [
      { t: 'snapshot', kind: 'pretty', title: 'T', busy: false, items: [] },
      { t: 'items', items: [{ id: 'a', text: 'secret' }] },
      { t: 'pty', data: 'aGk=' },
      { t: 'live', seq: 1, blocks: [] },
      { t: 'tab', tab: 'files', cards: [] },
      { t: 'files-res', vid: 'v1', rid: 'r1', path: 'a', ok: false, error: 'x' },
      { t: 'older-res', vid: 'v1', rid: 'r1', ok: true, items: [], hasMore: false, next: 0 },
      { t: 'prompt-state', pid: 'p1', state: 'declined', reason: 'no' },
      { t: 'draft', who: { id: 'owner', name: 'O', color: '#000' }, text: 'typing' },
      { t: 'meta', title: 'T' },
    ]) expect(ok(f)).toBeNull();
  });
  it('accepts a sealed frame and keeps only its routing fields and the sealed part', () => {
    expect(ok({ t: 'items', e, items: ['leak'] })).toEqual({ t: 'items', e });
    expect(ok({ t: 'snapshot', kind: 'cli', e, title: 'leak' })).toEqual({ t: 'snapshot', kind: 'cli', e });
    expect(ok({ t: 'older-res', vid: 'v1', rid: 'r1', e, ok: true })).toEqual({ t: 'older-res', vid: 'v1', rid: 'r1', e });
    expect(ok({ t: 'prompt-state', pid: 'p1', state: 'sent', e })).toEqual({ t: 'prompt-state', pid: 'p1', state: 'sent', e });
    expect(ok({ t: 'tab', tab: 'previews:inbox', e })).toEqual({ t: 'tab', tab: 'previews:inbox', e });
    expect(ok({ t: 'tab', tab: '../x', e })).toBeNull();
    expect(ok({ t: 'prompt-state', pid: 'p1', state: 'nope', e })).toBeNull();
  });
  it('keeps the plain frames that carry no text (state, busy, resize, presence, scroll, config, tabs, end)', () => {
    expect(ok({ t: 'busy', busy: true })).toEqual({ t: 'busy', busy: true });
    expect(ok({ t: 'resize', cols: 80, rows: 24, x: 1 })).toEqual({ t: 'resize', cols: 80, rows: 24 });
    expect(ok({ t: 'scroll', item: '12', fy: 0.5, bottom: false })).toEqual({ t: 'scroll', item: '12', fy: 0.5, bottom: false });
    expect(ok({ t: 'end' })).toEqual({ t: 'end' });
    expect(ok({ t: 'presence', who: { id: 'owner', name: 'O', color: '#000' }, cursor: null, sel: null, extra: 'x' }))
      .toEqual({ t: 'presence', who: { id: 'owner', name: 'O', color: '#000' }, cursor: null, sel: null });
  });
  it('refuses a sealed part over the size of its kind', () => {
    const big = { ...e, ct: 'A'.repeat(SEALED_HOST.meta.max + 4) };
    expect(ok({ t: 'meta', e: big })).toBeNull();
  });
});

describe('parseViewerWire (the room)', () => {
  const ok = (f: unknown) => parseViewerWire(JSON.stringify(f));
  it('refuses a plain prompt, edit, draft or files request', () => {
    expect(ok({ t: 'prompt', text: 'hi' })).toBeNull();
    expect(ok({ t: 'edit-prompt', pid: 'p1', text: 'hi' })).toBeNull();
    expect(ok({ t: 'draft', text: 'hi' })).toBeNull();
    expect(ok({ t: 'files', rid: 'r1', op: 'read', path: 'a' })).toBeNull();
  });
  it('accepts the sealed ones with their routing fields only', () => {
    expect(ok({ t: 'prompt', e, text: 'leak' })).toEqual({ t: 'prompt', e });
    expect(ok({ t: 'prompt', e, imageId: 'a'.repeat(32) })).toEqual({ t: 'prompt', e, imageId: 'a'.repeat(32) });
    expect(ok({ t: 'prompt', e, imageId: '../x' })).toBeNull();
    expect(ok({ t: 'edit-prompt', pid: 'p1', e })).toEqual({ t: 'edit-prompt', pid: 'p1', e });
    expect(ok({ t: 'draft', e })).toEqual({ t: 'draft', e });
    expect(ok({ t: 'files', rid: 'r1', e })).toEqual({ t: 'files', rid: 'r1', e });
  });
  it('keeps the plain ones (presence, activity, cancel, older)', () => {
    expect(ok({ t: 'cancel-prompt', pid: 'p1' })).toEqual({ t: 'cancel-prompt', pid: 'p1' });
    expect(ok({ t: 'older', rid: 'r1', before: 10, limit: 5 })).toEqual({ t: 'older', rid: 'r1', before: 10, limit: 5 });
    expect(ok({ t: 'activity', visible: true })).toEqual({ t: 'activity', visible: true });
  });
});

describe('ReplayGuard', () => {
  it('a counter that is not new is refused; a commit only after the frame opened', () => {
    const g = new ReplayGuard();
    expect(g.fresh('h', 'stream', 5)).toBe(true);
    g.commit('h', 'stream', 5);
    expect(g.fresh('h', 'stream', 5)).toBe(false);
    expect(g.fresh('h', 'stream', 4)).toBe(false);
    expect(g.fresh('h', 'stream', 6)).toBe(true);
    expect(g.fresh('v1', 'stream', 1)).toBe(true); // per sender
  });
  it('replace slots (snapshot, meta, tabs) take the same counter again (a re-send at a reconnect), never an older one', () => {
    const g = new ReplayGuard();
    g.commit('h', 'snapshot', 10);
    expect(g.fresh('h', 'snapshot', 10, true)).toBe(true);
    expect(g.fresh('h', 'snapshot', 9, true)).toBe(false);
  });
  it('dumps and seeds (the daemon keeps the prompt counters across a restart)', () => {
    const g = new ReplayGuard();
    g.commit('v1', 'prompt', 7);
    const h = new ReplayGuard(g.dump('prompt'), 'prompt');
    expect(h.fresh('v1', 'prompt', 7)).toBe(false);
    expect(h.fresh('v1', 'prompt', 8)).toBe(true);
  });
});
