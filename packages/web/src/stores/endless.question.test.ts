import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useEndless } from './endless';
import { api } from '../api/client';

const Q = { requestId: 'el-1', toolName: 'mcp__GoogleWorkspace__drive_trash_file', input: { fileId: 'f1' }, question: { server: 'GoogleWorkspace', tool: 'drive_trash_file', kind: 'approval' as const, message: 'Allow?', expiresAt: Date.now() + 60_000 } };

describe("Chat's server question", () => {
  beforeEach(() => { vi.restoreAllMocks(); useEndless.setState({ question: null }); });

  it('endless:question opens the card and null closes it; a malformed one shows nothing', () => {
    useEndless.getState().applyEvent({ type: 'endless:question', question: Q });
    expect(useEndless.getState().question?.requestId).toBe('el-1');
    useEndless.getState().applyEvent({ type: 'endless:question', question: null });
    expect(useEndless.getState().question).toBeNull();
    useEndless.getState().applyEvent({ type: 'endless:question', question: { requestId: 'x', question: { server: 1 } } });
    expect(useEndless.getState().question).toBeNull();
  });

  it('a tool that waits for approval has no question: its card opens too', () => {
    const T = { requestId: 'r1', toolName: 'Bash', input: { command: 'ls' } };
    useEndless.getState().applyEvent({ type: 'endless:question', question: T });
    expect(useEndless.getState().question).toEqual(T);
    useEndless.getState().applyEvent({ type: 'endless:question', question: { requestId: 'r1' } });
    expect(useEndless.getState().question).toBeNull();
  });

  it('an answer closes the card at once and posts the decision with the request id', async () => {
    const post = vi.spyOn(api, 'endlessAnswerQuestion').mockResolvedValue(undefined);
    useEndless.setState({ question: Q });
    await useEndless.getState().answerQuestion({ decision: 'allow', always: true });
    expect(post).toHaveBeenCalledWith({ requestId: 'el-1', decision: 'allow', always: true });
    expect(useEndless.getState().question).toBeNull();
  });

  it('a failed answer loads the state again, so a card that still waits comes back', async () => {
    vi.spyOn(api, 'endlessAnswerQuestion').mockRejectedValue(new Error('POST failed: 404'));
    const state = vi.spyOn(api, 'endlessState').mockResolvedValue({ turn: { status: 'running', error: null }, total: 0, compactor: { unbuilt: 0, merges: 0, running: 0 }, question: Q });
    useEndless.setState({ question: Q });
    await expect(useEndless.getState().answerQuestion({ decision: 'deny' })).rejects.toThrow();
    await vi.waitFor(() => expect(state).toHaveBeenCalled());
    await vi.waitFor(() => expect(useEndless.getState().question?.requestId).toBe('el-1'));
  });
});
