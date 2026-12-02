// The thread state frame (one renderer, 2026-12-02): booleans and numbers only, checked and copied.
import { describe, expect, it } from 'vitest';
import { cleanState, parseHostFrame } from '../src/protocol';

const ok = { t: 'state', busy: true, compacting: false, retry: null, signedOut: false, question: false };

describe('cleanState', () => {
  it('copies the known fields and drops any other key', () => {
    expect(cleanState({ ...ok, usage: { input_tokens: 9 }, cost: 1.5 })).toEqual(ok);
    expect(cleanState({ ...ok, retry: { attempt: 3, max: 10, status: 529, message: '/Users/x/secret' } })).toEqual({ ...ok, retry: { attempt: 3, max: 10, status: 529 } });
    expect(cleanState({ ...ok, retry: { attempt: 1, max: 0 } })).toEqual({ ...ok, retry: { attempt: 1, max: 0 } });
  });

  it('refuses a frame whose flags are not booleans', () => {
    expect(cleanState({ ...ok, busy: 'yes' })).toBeNull();
    expect(cleanState({ ...ok, compacting: 1 })).toBeNull();
    expect(cleanState({ ...ok, signedOut: undefined })).toBeNull();
    expect(cleanState({ ...ok, question: null })).toBeNull();
    expect(cleanState(null)).toBeNull();
    expect(cleanState({ ...ok, t: 'busy' })).toBeNull();
  });

  it('a retry is whole numbers in range, or none', () => {
    expect(cleanState({ ...ok, retry: { attempt: -1, max: 10 } })).toBeNull();
    expect(cleanState({ ...ok, retry: { attempt: 1.5, max: 10 } })).toBeNull();
    expect(cleanState({ ...ok, retry: { attempt: 1, max: 10, status: 'x' } })).toBeNull();
    expect(cleanState({ ...ok, retry: { attempt: 1e9, max: 10 } })).toBeNull();
    expect(cleanState({ ...ok, retry: 'soon' })).toBeNull();
  });

  it("keeps the owner's tool-calls choice (a boolean only); a frame without it stays as it was", () => {
    expect(cleanState({ ...ok, toolCalls: true })).toEqual({ ...ok, toolCalls: true });
    expect(cleanState({ ...ok, toolCalls: false })).toEqual({ ...ok, toolCalls: false });
    expect(cleanState({ ...ok, toolCalls: 'shown' })).toEqual(ok);
    expect(cleanState(ok)).toEqual(ok);
  });

  it('the room takes a state frame from the host', () => {
    expect(parseHostFrame(JSON.stringify(ok))).toMatchObject({ t: 'state' });
  });
});
