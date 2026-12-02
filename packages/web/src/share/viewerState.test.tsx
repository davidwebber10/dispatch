// The viewer page draws the thread state with the owner's own components, through ChatBody (one renderer,
// owner 2026-12-02: "the relay did not show compaction event").
import { render, screen, cleanup, act, waitFor } from '@testing-library/react';
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { PrettyView } from './PrettyView';

vi.mock('../stores/settings', () => import('./viewerShims/settings'));
vi.mock('../stores/navigation', () => import('./viewerShims/navigation'));
vi.mock('../stores/osConnections', () => import('./viewerShims/osConnections'));
vi.mock('../stores/spinnerWords', () => import('./viewerShims/spinnerWords'));
vi.mock('../components/endless/ClaudeLogin', () => import('./viewerShims/ClaudeLogin'));
vi.mock('../components/share/useViewerColor', () => import('./viewerShims/useViewerColor'));
vi.mock('../components/tabs/chat/timeline/InboxSentCard', () => import('./viewerShims/InboxSentCard'));

beforeAll(() => {
  class Noop { observe() {} unobserve() {} disconnect() {} }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = Noop;
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = Noop;
  Element.prototype.scrollTo = Element.prototype.scrollTo || (() => {});
});
afterEach(() => { cleanup(); });

let seq = 0;
const at = (payload: unknown) => { seq += 1; return { id: String(seq), seq, kind: 'event', at: '2026-12-02T00:00:00Z', payload }; };
const user = (text: string) => at({ type: 'user', message: { role: 'user', content: text } });
const assistant = (text: string) => at({ type: 'assistant', uuid: `vs-${seq + 1}`, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const idle = { compacting: false, retry: null, signedOut: false, question: false };
const working = () => document.querySelector('.dispatch-wiggle');

describe('the viewer draws the thread state', () => {
  it('a compaction: the owner\'s bar ("Compacting context…"), and no Working row', () => {
    render(<PrettyView items={[user('go'), assistant('ok')]} busy thread={{ ...idle, compacting: true }} />);
    expect(screen.getByText('Compacting context…')).toBeInTheDocument();
    expect(working()).toBeNull();
  });

  it('an API retry: the owner\'s retry row in place of Working', () => {
    render(<PrettyView items={[user('go')]} busy thread={{ ...idle, retry: { attempt: 3, max: 10, status: 529 } }} />);
    expect(screen.getByText(/API overloaded/)).toBeInTheDocument();
    expect(screen.getByText(/3\/10/)).toBeInTheDocument();
    expect(working()).toBeNull();
  });

  // Viewers follow the owner's "show or hide tool calls" choice (owner 2026-12-02): the state frame's toolCalls.
  it("tool calls: Hidden by default (the compact fold), and every call's row when the owner shows them", () => {
    const calls = at({ type: 'assistant', uuid: 'vt', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: '/a.ts' } },
      { type: 'tool_use', id: 'r2', name: 'Read', input: { file_path: '/b.ts' } },
    ] } });
    const done = at({ type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'r1', content: 'one' }, { type: 'tool_result', tool_use_id: 'r2', content: 'two' },
    ] } });
    const items = [user('go'), calls, done, assistant('done')];
    const { rerender } = render(<PrettyView scopeId="share:tc" items={items} busy={false} thread={idle} />);
    expect(screen.queryAllByTestId('tool-row')).toHaveLength(0);
    rerender(<PrettyView scopeId="share:tc" items={items} busy={false} thread={{ ...idle, toolCalls: true }} />);
    expect(screen.queryAllByTestId('tool-row').length).toBeGreaterThanOrEqual(2);
    rerender(<PrettyView scopeId="share:tc" items={items} busy={false} thread={{ ...idle, toolCalls: false }} />);
    expect(screen.queryAllByTestId('tool-row')).toHaveLength(0);
  });

  // Smooth reveal of live text (owner 2026-12-02): the live row shows its text at the owner's pace, not at once.
  it('live text reveals over a few frames, as on the owner page', async () => {
    const queued: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => queued.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    try {
      const words = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda';
      const items = [user('go')];
      const { container, rerender } = render(<PrettyView items={items} busy live={[]} />);
      rerender(<PrettyView items={items} busy live={[{ kind: 'assistant', text: words, uuid: 'live-b0' }]} />);
      expect(container.textContent).not.toContain('lambda');
      for (let k = 0; k < 500 && queued.length; k++) act(() => { queued.shift()!(0); });
      // The owner's AssistantText parses a streaming text on a throttle (leaves.tsx STREAM_QUIET_MS).
      await waitFor(() => expect(container.textContent).toContain(words), { timeout: 2000 });
    } finally { vi.unstubAllGlobals(); }
  });

  it('busy with no state frame (an older daemon): the Working row, as before', () => {
    render(<PrettyView items={[user('go')]} busy />);
    expect(working()).not.toBeNull();
  });

  it('a waiting question: the owner\'s question card, read-only, with who answers it', () => {
    const ask = at({ type: 'assistant', uuid: 'vq', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'aq', name: 'AskUserQuestion', input: { questions: [{ question: 'Ready to ship?', header: 'Release', options: [{ label: 'Yes' }, { label: 'No' }] }] } }] } });
    render(<PrettyView items={[user('go'), ask]} busy thread={{ ...idle, question: true }} ownerName="David" />);
    expect(screen.getByText('Ready to ship?')).toBeInTheDocument();
    expect(screen.getByText(/David answers this question/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Submit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Other' })).toBeNull();
    for (const b of screen.getAllByRole('button', { name: /Yes|No/ })) expect(b).toBeDisabled();
    expect(working()).toBeNull();
  });

  it('signed out: a read-only notice in place of the failed result, and the CLI\'s login prose is gone', () => {
    const items = [
      user('hi'),
      at({ type: 'assistant', uuid: 'syn', message: { role: 'assistant', content: [{ type: 'text', text: 'Not logged in · Please run /login' }] } }),
      at({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' }),
    ];
    const { container } = render(<PrettyView items={items} busy={false} thread={{ ...idle, signedOut: true }} ownerName="David" />);
    expect(screen.getByTestId('viewer-signed-out').textContent).toMatch(/David must sign in again/);
    expect(container.textContent).not.toContain('Not logged in');
    expect(screen.queryByRole('button', { name: /Sign in|Log in/ })).toBeNull();
  });
});
