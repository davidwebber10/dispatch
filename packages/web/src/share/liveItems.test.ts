import { describe, it, expect } from 'vitest';
import { initialState, shareReducer, type ShareState } from './state';
import { liveItems } from './liveItems';
import type { RoomToViewerFrame } from './protocol';

const frame = (s: ShareState, f: unknown) => shareReducer(s, { type: 'frame', frame: f as RoomToViewerFrame, now: 0 });
const item = (seq: number, text: string) => ({ id: String(seq), seq, kind: 'assistant', at: '2026-12-02T00:00:00Z', payload: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } } });

describe('live text on the viewer page (2026-12-02)', () => {
  it('folds live frames into streaming items of the owner\'s shape (text, thinking, tool input)', () => {
    let s = frame(initialState, { t: 'snapshot', kind: 'pretty', title: 'T', busy: true, items: [item(1, 'before')] });
    s = frame(s, { t: 'live', seq: 1, blocks: [{ key: 'b1', kind: 'thinking', at: 0, text: 'hm ' }, { key: 'b2', kind: 'text', at: 0, text: 'Hello ' }] });
    s = frame(s, { t: 'live', seq: 1, blocks: [{ key: 'b1', kind: 'thinking', at: 3, text: '' }, { key: 'b2', kind: 'text', at: 6, text: 'world ' }] });
    expect(liveItems(s)).toEqual([
      { kind: 'thinking', text: 'hm ', uuid: 'live-b1' },
      { kind: 'assistant', text: 'Hello world ', uuid: 'live-b2' },
    ]);
    s = frame(s, { t: 'live', seq: 1, blocks: [{ key: 'b3', kind: 'tool', at: 0, text: '{"command": "ls ', name: 'Bash', id: 'tu1' }] });
    expect(liveItems(s)).toEqual([{ kind: 'tool', toolName: 'Bash', toolId: 'tu1', toolInput: '{"command": "ls ', uuid: 'live-b3' }]);
  });

  it('the item that ends a block replaces its live row: no duplicate, even before the next live frame', () => {
    let s = frame(initialState, { t: 'snapshot', kind: 'pretty', title: 'T', busy: true, items: [item(1, 'before')] });
    s = frame(s, { t: 'live', seq: 1, blocks: [{ key: 'b2', kind: 'text', at: 0, text: 'Hello world ' }] });
    expect(liveItems(s)).toHaveLength(1);
    s = frame(s, { t: 'items', items: [item(2, 'Hello world.')] });
    expect(liveItems(s)).toEqual([]); // the item (seq 2) is newer than the live frame (seq 1)
    s = frame(s, { t: 'live', seq: 2, blocks: [] });
    expect(liveItems(s)).toEqual([]);
    // A block that streams after the item shows again.
    s = frame(s, { t: 'live', seq: 2, blocks: [{ key: 'b3', kind: 'text', at: 0, text: 'Next ' }] });
    expect(liveItems(s)).toEqual([{ kind: 'assistant', text: 'Next ', uuid: 'live-b3' }]);
  });

  it('a late viewer shows the tail of a long block after an ellipsis; a malformed frame and a host that goes away clear nothing wrong', () => {
    let s = frame(initialState, { t: 'live', seq: 0, blocks: [{ key: 'b1', kind: 'text', at: 900, text: 'the tail ', full: true }] });
    expect(liveItems(s)[0].text).toBe('… the tail ');
    const bad = frame(s, { t: 'live', seq: 0, blocks: [{ key: 'b1', kind: 'html', at: 0, text: 'x' }] });
    expect(bad).toBe(s);
    s = frame(s, { t: 'host', online: false });
    expect(liveItems(s)).toEqual([]);
  });
});
