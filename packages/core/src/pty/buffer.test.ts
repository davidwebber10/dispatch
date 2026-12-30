import { describe, expect, test } from 'vitest';
import { RingBuffer, REPLAY_STATE_PREAMBLE } from './buffer.js';

describe('RingBuffer.trimToNow — width-change eviction', () => {
  test('empties the replayable window but keeps the lifetime counters monotonic', () => {
    const b = new RingBuffer();
    b.write('era-one line\n');
    const written = b.totalWritten();
    b.trimToNow();
    expect(b.getContents()).toBe('');
    expect(b.size()).toBe(0);
    expect(b.totalWritten()).toBe(written); // nothing un-written, only evicted
    expect(b.startOffset()).toBe(written); // the next byte is the first replayable one
  });

  test('marks the replay incomplete — an attaching client must get the repaint nudge', () => {
    const b = new RingBuffer();
    b.write('old width\n');
    expect(b.isReplayComplete()).toBe(true);
    b.trimToNow();
    expect(b.isReplayComplete()).toBe(false);
  });

  test('bytes written after the trim replay normally, with the slice anchored past the trim', () => {
    const b = new RingBuffer();
    b.write('wrapped-for-250-cols......\n');
    b.trimToNow();
    const boundary = b.startOffset();
    b.write('fresh line at the new width\n');
    expect(b.getContents()).toBe('fresh line at the new width\n');
    const slice = b.getSlice();
    // A mid-stream slice carries the state preamble and starts at the boundary.
    expect(slice.data).toBe(REPLAY_STATE_PREAMBLE + 'fresh line at the new width\n');
    expect(slice.startOffset).toBe(boundary);
  });

  test('trimming an empty ring is a no-op on the counters', () => {
    const b = new RingBuffer();
    b.trimToNow();
    expect(b.size()).toBe(0);
    expect(b.totalWritten()).toBe(0);
    expect(b.getContents()).toBe('');
  });
});

// 2026-12-30: the phone's ghost lines. A replay must say which rows each part of it was drawn for.
describe('RingBuffer sizes — the grid each part of a replay was drawn for', () => {
  test('a full replay lists each size at the string index where it starts, multi-byte text included', () => {
    const b = new RingBuffer();
    b.markSize(45, 40);
    b.write('⏺ one\n');
    b.markSize(45, 22);
    b.write('– two\n');
    b.markSize(45, 40);
    b.write('three\n');
    const { data, sizes } = b.getSlice();
    expect(sizes.map((s) => s.rows)).toEqual([40, 22, 40]);
    expect(sizes[0].at).toBe(0);
    expect(data.slice(sizes[1].at, sizes[2].at)).toBe('– two\n');
    expect(data.slice(sizes[2].at)).toBe('three\n');
  });

  test('a capped slice starts with the size in force at its first byte, and counts the preamble', () => {
    const b = new RingBuffer();
    b.markSize(45, 40);
    b.write('a long first line\n');
    b.markSize(45, 22);
    b.write('second\nthird\n');
    b.markSize(45, 30);
    b.write('last\n');
    const { data, sizes } = b.getSlice(12);
    expect(data).toBe(REPLAY_STATE_PREAMBLE + 'third\nlast\n');
    expect(sizes).toEqual([{ at: 0, cols: 45, rows: 22 }, { at: data.indexOf('last'), cols: 45, rows: 30 }]);
  });

  test('a size with no output is not kept, and an evicted part takes its size with it', () => {
    const b = new RingBuffer();
    b.markSize(120, 40);
    b.markSize(45, 39);
    b.markSize(45, 40);
    b.write('x\n');
    expect(b.getSlice().sizes).toEqual([{ at: 0, cols: 45, rows: 40 }]);
    b.trimToNow();
    b.markSize(60, 20);
    b.write('y\n');
    expect(b.getSlice().sizes).toEqual([{ at: 0, cols: 60, rows: 20 }]);
  });
});
