import { describe, it, expect } from 'vitest';
import { foldItems, upsertItems, viewerOf } from './items';
import { canChange, cleanAnchor, initialState, promptLabel, shareReducer, timeLeft, type MyPrompt, type ShareAction, type ShareState } from './state';
import { itemsFromEvent } from '../lib/convFold';
import type { RoomToViewerFrame } from './protocol';

const item = (seq: number, payload: unknown) => ({ id: String(seq), seq, kind: 'x', at: '2026-12-01T00:00:00Z', payload });
const userText = (text: string, extra: Record<string, unknown> = {}) => ({ type: 'user', message: { role: 'user', content: text }, ...extra });
const assistant = (content: unknown[]) => ({ type: 'assistant', uuid: 'u1', message: { role: 'assistant', content } });

describe('journal items → ConvItems', () => {
  it('uses the same fold as the journal frame of the app', () => {
    const payload = assistant([{ type: 'text', text: 'Hi **there**' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a.ts' } }]);
    const { groups } = foldItems([item(3, payload)]);
    expect(groups).toEqual([{ id: '3', rows: itemsFromEvent(payload, undefined, 3) }]);
    expect(groups[0].rows.map((r) => r.kind)).toEqual(['assistant', 'tool']);
  });

  it('pairs a tool result with its tool by id, shows thinking as the owner does, and shows a turn end with time and turns only', () => {
    const { groups, results } = foldItems([
      item(1, assistant([{ type: 'thinking', thinking: 'hmm' }, { type: 'tool_use', id: 't9', name: 'Bash', input: { command: 'ls' } }])),
      item(2, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't9', content: [{ type: 'text', text: 'a\nb' }] }] } }),
      item(3, { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.1, duration_ms: 5900, num_turns: 1, usage: { input_tokens: 500, output_tokens: 101 } }),
      item(4, { type: 'result', subtype: 'error', is_error: true, result: 'boom', total_cost_usd: 2, duration_ms: 1000 }),
    ]);
    expect(groups.map((g) => g.id)).toEqual(['1', '3', '4']);
    expect(groups[0].rows.map((r) => r.kind)).toEqual(['thinking', 'tool']);
    expect(results.get('t9')?.text).toBe('a\nb');
    // The owner's footer row, with the time and the turns; never the cost or the tokens (lead 2026-12-02).
    expect(groups[1].rows[0]).toEqual({ kind: 'result', isError: false, durationMs: 5900, turns: 1, seq: 3 });
    expect(groups[2].rows[0]).toMatchObject({ kind: 'result', isError: true, text: 'boom', durationMs: 1000 });
    expect(groups[2].rows[0]).not.toHaveProperty('costUsd');
  });

  it('a viewer message names its sender (meta, or the model prefix) and drops the prefix', () => {
    const a = foldItems([item(1, userText('[Shared viewer Ana] can you check?', { meta: { source: 'viewer', viewerName: 'Ana' } }))]);
    expect(a.groups[0].rows[0]).toMatchObject({ kind: 'user', text: 'can you check?', viewerName: 'Ana' });
    const b = foldItems([item(1, userText('[Shared viewer Bo] hi'))]);
    expect(b.groups[0].rows[0]).toMatchObject({ text: 'hi', viewerName: 'Bo' });
    expect(viewerOf(null, 'plain')).toBeNull();
    const own = foldItems([item(2, userText('my own words'))]);
    expect(own.groups[0].rows[0].viewerName).toBeUndefined();
  });

  it("a helper agent: its steps join the timeline as on the owner's page, its prose does not", () => {
    const { groups, results } = foldItems([
      item(1, assistant([{ type: 'text', text: 'main words' }])),
      item(2, { ...assistant([{ type: 'text', text: 'Now the service changes.' }]), parent_tool_use_id: 'toolu_9' }),
      item(3, { ...assistant([{ type: 'tool_use', id: 's1', name: 'Bash', input: { command: 'ls' } }]), parent_tool_use_id: 'toolu_9' }),
      item(4, { type: 'user', parent_tool_use_id: 'toolu_9', message: { content: [{ type: 'tool_result', tool_use_id: 's1', content: 'x' }] } }),
      item(5, { type: 'result', subtype: 'success', is_error: false, duration_ms: 9, parent_tool_use_id: 'toolu_9' }),
    ]);
    expect(groups.map((g) => g.id)).toEqual(['1', '3']);
    expect(groups[1].rows.map((r) => r.kind)).toEqual(['tool']);
    expect(results.get('s1')?.text).toBe('x');
  });

  it('skips malformed items', () => {
    expect(foldItems([null, 5, { id: 1 }, { nope: true }]).groups).toEqual([]);
  });
});

describe('items upsert', () => {
  it('replaces by id in place and appends new ids', () => {
    const a = item(1, userText('one'));
    const b = item(2, userText('two'));
    const b2 = item(2, userText('two, edited'));
    const c = item(3, userText('three'));
    expect(upsertItems([a, b], [b2, c])).toEqual([a, b2, c]);
  });

  it('the reducer folds snapshot then items frames', () => {
    let s = reduce(initialState, { t: 'snapshot', kind: 'pretty', title: 'T', busy: true, items: [item(1, userText('one'))] });
    s = reduce(s, { t: 'items', items: [item(1, userText('uno')), item(2, userText('two'))] });
    expect(s.items).toHaveLength(2);
    expect((s.items[0] as { payload: { message: { content: string } } }).payload.message.content).toBe('uno');
    expect(s.busy).toBe(true);
    s = reduce(s, { t: 'busy', busy: false });
    expect(s.busy).toBe(false);
  });
});

function reduce(s: ShareState, frame: RoomToViewerFrame, now = 1000): ShareState {
  return shareReducer(s, { type: 'frame', frame, now });
}
function act(s: ShareState, a: ShareAction): ShareState { return shareReducer(s, a); }

const config = { mode: 'interact' as const, tools: ['Read'], expiresAt: 5_000_000, title: 'Fix the build' };

describe('frames', () => {
  it('hello, host, config, viewers, ended', () => {
    let s = reduce(initialState, { t: 'hello', vid: 'v1', name: 'Ana', color: '#e5484d', kind: 'pretty', config, hostOnline: false });
    expect(s).toMatchObject({ connected: true, kind: 'pretty', hostOnline: false, title: '', me: { id: 'v1', name: 'Ana' } });
    s = reduce(s, { t: 'host', online: true });
    expect(s.hostOnline).toBe(true);
    s = reduce(s, { t: 'config', config: { ...config, mode: 'view' } });
    expect(s.config?.mode).toBe('view');
    s = reduce(s, { t: 'viewers', list: [{ vid: 'v1', name: 'Ana' }, { vid: 'v2', name: 'Bo' }] });
    expect(s.viewers).toHaveLength(2);
    s = reduce(s, { t: 'ended', reason: 'revoked' });
    expect(s.ended).toBe('revoked');
  });

  it('hello on a reconnect: the page is as after a refresh (no stale live text, cursors or drafts), my prompts stay', () => {
    const hello = { t: 'hello' as const, vid: 'v1', name: 'Ana', color: '#e5484d', kind: 'pretty' as const, config, hostOnline: true };
    let s = reduce(initialState, hello);
    s = reduce(s, { t: 'meta', title: '', ownerName: 'David' });
    s = reduce(s, { t: 'live', seq: 4, blocks: [{ key: 'b1', kind: 'tool', at: 0, text: '{"command":"npm test"}', full: true, name: 'Bash', id: 't1' }] });
    s = reduce(s, { t: 'presence', who: { id: 'owner', name: 'David', color: '#000' }, cursor: { col: 1, row: 1 }, sel: null });
    s = reduce(s, { t: 'draft', who: { id: 'owner', name: 'David', color: '#000' }, text: 'typing' });
    s = reduce(s, { t: 'scroll', item: '4', fy: 0.5, bottom: false });
    s = act(s, { type: 'send', localId: 'l1', text: 'hi', now: 1 });
    expect(s.live).toHaveLength(1);
    s = act(s, { type: 'socket', open: false });
    // The relay restarted; the frames that ended the step went while this page was away.
    s = reduce(s, hello);
    expect(s.live).toEqual([]);
    expect(s.liveSeq).toBe(0);
    expect(s.peers).toEqual({});
    expect(s.drafts).toEqual({});
    expect(s.ownerScroll).toBeNull();
    expect(s.prompts).toHaveLength(1);
    expect(s.ownerName).toBe('David');
  });

  it('Fable M1: the owner name comes only from the sealed meta, never from a plain hello, presence or draft', () => {
    let s = reduce(initialState, { t: 'hello', vid: 'v1', name: 'Ana', color: '#e5484d', kind: 'pretty', config, hostOnline: true, ownerName: 'Forged' });
    expect(s.ownerName).toBeNull();
    s = reduce(s, { t: 'presence', who: { id: 'owner', name: 'Forged', color: '#0090ff' }, cursor: { item: '1', fx: 0, fy: 0 }, sel: null });
    s = reduce(s, { t: 'draft', who: { id: 'owner', name: 'Forged', color: '#0090ff' }, text: 'x' });
    expect(s.ownerName).toBeNull();
    s = reduce(s, { t: 'meta', title: 'T', ownerName: 'David' });
    expect(s.ownerName).toBe('David');
    s = reduce(s, { t: 'presence', who: { id: 'owner', name: 'Owner', color: '#0090ff' }, cursor: { item: '1', fx: 0, fy: 0 }, sel: null });
    expect(s.ownerName).toBe('David');
  });

  it('Fable re-review L-3: the title comes only from sealed frames, never from the plain hello or config', () => {
    let s = reduce(initialState, { t: 'hello', vid: 'v1', name: 'Ana', color: '#e5484d', kind: 'pretty', config: { ...config, title: 'Forged by the relay' }, hostOnline: true });
    expect(s.title).toBe('');
    s = reduce(s, { t: 'meta', title: 'Real title' });
    s = reduce(s, { t: 'config', config: { ...config, title: 'Forged again' } });
    expect(s.title).toBe('Real title');
  });

  it('presence: keeps others (not me), drops a cleared or departed peer', () => {
    let s = reduce(initialState, { t: 'hello', vid: 'v1', name: 'Ana', color: '#e5484d', kind: 'pretty', config, hostOnline: true });
    s = reduce(s, { t: 'presence', who: { id: 'v1', name: 'Ana', color: '#e5484d' }, cursor: { item: '1', fx: 0, fy: 0 }, sel: null });
    expect(s.peers).toEqual({});
    s = reduce(s, { t: 'presence', who: { id: 'owner', name: 'David', color: '#0090ff' }, cursor: { item: '1', fx: 0, fy: 0 }, sel: null }, 42);
    s = reduce(s, { t: 'presence', who: { id: 'v2', name: 'Bo', color: '#46a758' }, cursor: null, sel: { item: '1', start: 0, end: 3 } });
    expect(Object.keys(s.peers)).toEqual(['owner', 'v2']);
    expect(s.peers.owner.at).toBe(42);
    s = reduce(s, { t: 'viewers', list: [{ vid: 'v1', name: 'Ana' }] });
    expect(Object.keys(s.peers)).toEqual(['owner']);
    s = reduce(s, { t: 'presence', who: { id: 'owner', name: 'David', color: '#0090ff' }, cursor: null, sel: null });
    expect(s.peers).toEqual({});
  });
});

describe('prompt state transitions', () => {
  it('Sending → Checking → Waiting for the owner → Sent', () => {
    let s = act(initialState, { type: 'send', localId: 'l1', text: 'hello', now: 1 });
    expect(promptLabel(s.prompts[0])).toBe('Sending');
    s = reduce(s, { t: 'prompt-ack', pid: 'p1', text: 'hello' });
    expect(s.prompts[0]).toMatchObject({ pid: 'p1', state: 'checking' });
    expect(promptLabel(s.prompts[0])).toBe('Checking');
    s = reduce(s, { t: 'prompt-state', pid: 'p1', state: 'waiting' });
    expect(promptLabel(s.prompts[0])).toBe('Waiting for the owner');
    // Approved, but the thread is busy: it waits in the queue for the thread's turn to end.
    s = reduce(s, { t: 'prompt-state', pid: 'p1', state: 'queued' });
    expect(promptLabel(s.prompts[0])).toBe('Next, after this turn');
    s = reduce(s, { t: 'prompt-state', pid: 'p1', state: 'sent' });
    expect(promptLabel(s.prompts[0])).toBe('Sent');
  });

  it('my edit and my cancel: the daemon\'s text replaces mine; Withdrawn is final; a bad text field is ignored', () => {
    let s = act(initialState, { type: 'send', localId: 'l1', text: 'first', now: 1 });
    s = reduce(s, { t: 'prompt-ack', pid: 'p1', text: 'first' });
    s = reduce(s, { t: 'prompt-state', pid: 'p1', state: 'waiting' });
    s = reduce(s, { t: 'prompt-state', pid: 'p1', state: 'checking', text: 'second' });
    expect(s.prompts[0]).toMatchObject({ text: 'second', state: 'checking' });
    s = reduce(s, { t: 'prompt-state', pid: 'p1', state: 'waiting', text: 5 } as never);
    expect(s.prompts[0].text).toBe('second');
    s = reduce(s, { t: 'prompt-state', pid: 'p1', state: 'cancelled', reason: 'You cancelled it.' });
    expect(promptLabel(s.prompts[0])).toBe('Withdrawn');
  });

  it('canChange: only a prompt that waits for the owner or the thread', () => {
    const p = (state: MyPrompt['state'], pid: string | undefined = 'p1') => ({ localId: 'l', text: 'x', at: 0, state, pid });
    expect(canChange(p('waiting'))).toBe(true);
    expect(canChange(p('queued'))).toBe(true);
    for (const st of ['sending', 'checking', 'sent', 'declined', 'blocked', 'cancelled', 'failed'] as const) expect(canChange(p(st))).toBe(false);
    expect(canChange({ localId: 'l', text: 'x', at: 0, state: 'waiting' })).toBe(false); // not acknowledged: no pid
  });

  it('a not-editable room error is a notice', () => {
    const s = reduce(initialState, { t: 'error', code: 'not-editable', message: 'That message can no longer change.' });
    expect(s.notice).toBe('That message can no longer change.');
  });

  it('Declined and Blocked carry the reason', () => {
    let s = act(initialState, { type: 'send', localId: 'l1', text: 'a', now: 1 });
    s = act(s, { type: 'send', localId: 'l2', text: 'b', now: 2 });
    s = reduce(s, { t: 'prompt-ack', pid: 'p2', text: 'b' }); // acks match by text
    s = reduce(s, { t: 'prompt-ack', pid: 'p1', text: 'a' });
    s = reduce(s, { t: 'prompt-state', pid: 'p1', state: 'declined' });
    s = reduce(s, { t: 'prompt-state', pid: 'p2', state: 'blocked', reason: 'asks for secrets' });
    expect(s.prompts.map(promptLabel)).toEqual(['Declined', 'Blocked: asks for secrets']);
  });

  it('a room error fails the unacknowledged send; an error with no send is a notice', () => {
    let s = act(initialState, { type: 'send', localId: 'l1', text: 'a', now: 1 });
    s = reduce(s, { t: 'error', code: 'rate-limited', message: 'Wait a few seconds before the next message.' });
    expect(s.prompts[0]).toMatchObject({ state: 'failed', error: 'Wait a few seconds before the next message.' });
    expect(s.notice).toBeNull();
    s = reduce(s, { t: 'error', code: 'host-offline', message: 'The owner is offline. Try again later.' });
    expect(s.notice).toBe('The owner is offline. Try again later.');
    s = act(s, { type: 'dismiss', localId: 'l1' });
    expect(s.prompts).toEqual([]);
  });
});

describe('timeLeft', () => {
  it('formats the time to the end', () => {
    expect(timeLeft(null, 0)).toBeNull();
    expect(timeLeft(30_000, 0)).toBe('Less than a minute left');
    expect(timeLeft(12 * 60_000 + 5, 0)).toBe('12 min left');
    expect(timeLeft(112 * 60_000, 0)).toBe('1 h 52 min left');
    expect(timeLeft(3 * 1440 * 60_000 + 2 * 3600_000, 0)).toBe('3 d 2 h left');
  });
  it('Fable M1: the owner name never comes from a draft frame (an empty one included)', () => {
    const s = shareReducer(initialState, { type: 'frame', now: 1, frame: { t: 'draft', who: { id: 'owner', name: 'David', color: '#0090ff' }, text: '' } as never });
    expect(s.ownerName).toBeNull();
  });
});

describe('cleanAnchor keeps a precise anchor', () => {
  it('keeps path, part fractions, character and pixel offset; clamps the item fractions; drops unknown keys', () => {
    expect(cleanAnchor({ item: '7', fx: 1.5, fy: 0.2, path: ['tool:t1', 'tool:t1:output'], px: 0.5, py: 0.1, ch: 12, dx: 2, dy: 3, junk: 1 }))
      .toEqual({ item: '7', fx: 1.5, fy: 0.2, path: ['tool:t1', 'tool:t1:output'], px: 0.5, py: 0.1, ch: 12, dx: 2, dy: 3 });
  });
  it('an old anchor stays as it was', () => {
    expect(cleanAnchor({ item: '7', fx: 0.1, fy: 0.2 })).toEqual({ item: '7', fx: 0.1, fy: 0.2 });
  });
  it('refuses a bad detail', () => {
    expect(cleanAnchor({ item: '7', fx: 0.1, fy: 0.2, path: ['bad part'] })).toBeNull();
  });
});

describe('viewer images (spec 2026-12-01-share-viewer-images-design.md)', () => {
  it('images are off until the room says on; the images frame turns them on and off', () => {
    expect(initialState.images).toBe(false);
    let s = reduce(initialState, { t: 'images', on: true } as never);
    expect(s.images).toBe(true);
    s = reduce(s, { t: 'images', on: false } as never);
    expect(s.images).toBe(false);
  });

  it('an unknown frame leaves the state as it is (a newer room never breaks the page)', () => {
    const s = reduce(initialState, { t: 'something-new' } as never);
    expect(s).toBe(initialState);
  });

  it('a message with an image keeps its preview, and an image with no text matches its ack', () => {
    let s = act(initialState, { type: 'send', localId: 'l1', text: '', now: 1, image: { url: 'blob:x', width: 40, height: 30 } });
    expect(s.prompts[0].image).toEqual({ url: 'blob:x', width: 40, height: 30 });
    s = reduce(s, { t: 'prompt-ack', pid: 'p1', text: '' });
    expect(s.prompts[0]).toMatchObject({ pid: 'p1', state: 'checking', image: { url: 'blob:x' } });
  });

  it('a refused image fails the message that waits for its ack, in plain words', () => {
    let s = act(initialState, { type: 'send', localId: 'l1', text: 'look', now: 1, image: { url: 'blob:x', width: 4, height: 4 } });
    s = reduce(s, { t: 'error', code: 'image', message: 'Images are off for this link.' } as never);
    expect(s.prompts[0]).toMatchObject({ state: 'failed', error: 'Images are off for this link.' });
    expect(s.notice).toBeNull();
  });
});

// The state frame (one renderer, 2026-12-02): the thread's busy, compaction, API retry, sign-in and question state.
describe('the state frame', () => {
  const live: ShareState = { ...initialState, connected: true, hostOnline: true };
  const frame = (f: Record<string, unknown>) => shareReducer(live, { type: 'frame', frame: f as unknown as RoomToViewerFrame, now: 1 });
  const ok = { t: 'state', busy: true, compacting: true, retry: { attempt: 2, max: 10, status: 529 }, signedOut: false, question: false };

  it('sets busy and the thread state, copied (an unknown key is dropped)', () => {
    const s = frame({ ...ok, usage: { input_tokens: 1 } });
    expect(s.busy).toBe(true);
    expect(s.thread).toEqual({ compacting: true, retry: { attempt: 2, max: 10, status: 529 }, signedOut: false, question: false, toolCalls: false });
  });

  it("carries the owner's tool-calls choice; a frame without it (an older daemon) is Hidden", () => {
    expect(frame({ ...ok, toolCalls: true }).thread?.toolCalls).toBe(true);
    expect(frame({ ...ok, toolCalls: false }).thread?.toolCalls).toBe(false);
    expect(frame(ok).thread?.toolCalls).toBe(false);
    expect(frame({ ...ok, toolCalls: 'shown' }).thread?.toolCalls).toBe(false);
  });

  it('a malformed frame changes nothing', () => {
    expect(frame({ ...ok, busy: 'yes' })).toBe(live);
    expect(frame({ ...ok, retry: { attempt: -3, max: 1 } })).toBe(live);
  });

  it('the host going offline, or the share ending, clears it', () => {
    const s = frame(ok);
    expect(shareReducer(s, { type: 'frame', frame: { t: 'host', online: false }, now: 2 }).thread).toBeNull();
    expect(shareReducer(s, { type: 'frame', frame: { t: 'ended', reason: 'revoked' } as RoomToViewerFrame, now: 2 }).thread).toBeNull();
  });
});

describe('the meta frame (protocol 2: the title and the owner name come sealed)', () => {
  it('sets the title and the owner name; an empty one keeps what the page had', () => {
    let s = shareReducer(initialState, { type: 'frame', frame: { t: 'meta', title: 'Plan', ownerName: 'David' }, now: 1 });
    expect(s).toMatchObject({ title: 'Plan', ownerName: 'David' });
    s = shareReducer(s, { type: 'frame', frame: { t: 'meta', title: '' }, now: 2 });
    expect(s).toMatchObject({ title: 'Plan', ownerName: 'David' });
  });
});
