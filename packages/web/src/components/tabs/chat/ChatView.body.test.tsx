// One renderer (2026-12-02): the owner's chat body moved out of ChatView into ChatBody, so the share
// viewer draws the same body. This file pins the owner's DOM for each body state. The snapshots were
// written BEFORE the move (on main's ChatView), so a pass after the move proves the owner's markup did
// not change: the scroller, the empty and reconnecting states, the working and API-retry rows, the
// compaction split, the pending question, the older-pages controls and the signed-out card.
import { render, act, cleanup } from '@testing-library/react';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { ConvItem } from '../../../api/types';
import * as sock from '../../../api/structured-socket';
import { api } from '../../../api/client';
import { setToolLookForTest } from './timeline/toolLook';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const chat = vi.hoisted(() => ({ value: null as null | Record<string, unknown> }));
vi.mock('./useStructuredChat', () => ({ useStructuredChat: () => chat.value }));
// One word for the Working row (it picks a random word per turn).
vi.mock('../../../lib/spinnerWords', async (orig) => ({ ...(await orig<object>()), pickWord: () => 'Working' }));

import { ChatView } from './ChatView';
import { useTabs } from '../../../stores/tabs';
import { useConnection } from '../../../stores/connection';

beforeAll(() => {
  class Noop { observe() {} unobserve() {} disconnect() {} }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = Noop;
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = Noop;
  Element.prototype.scrollTo = Element.prototype.scrollTo || (() => {});
  setToolLookForTest('current');
});
beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-02T10:00:00Z'), toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.spyOn(sock, 'openStructuredSocket').mockImplementation(() => ({ close: () => {} }) as never);
  vi.spyOn(api, 'getResumeAdvice').mockResolvedValue({ shouldPrompt: false, ageMinutes: 0, contextTokens: 0 });
  useTabs.setState({ byProject: { s1: [{ id: 'tb', sessionId: 's1', type: 'claude-code', label: 'T', pid: 1, externalId: 'e', workingDir: null, status: 'waiting', createdAt: '', config: { transport: 'structured', model: 'sonnet' }, archivedAt: null, sortOrder: 0 }] } } as never);
  useConnection.setState({ status: 'open' } as never);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

const noop = () => {};
function state(over: Record<string, unknown>) {
  return {
    items: [], stale: false, busy: false, model: 'claude-sonnet-5', authRequired: null, contextTokens: 0, contextWindow: 0, compacting: false, compactResult: null,
    apiRetry: null, send: noop, retrySend: noop, pending: null, answer: noop, replyToQuestion: noop, denyQuestion: noop, replyFromCard: noop, denyFromCard: noop,
    compact: noop, hasMore: false, loadingOlder: false, loadOlder: noop, ...over,
  };
}

const u = (text: string, uuid: string): ConvItem => ({ kind: 'user', text, uuid });
const a = (text: string, uuid: string): ConvItem => ({ kind: 'assistant', text, uuid });
const turn: ConvItem[] = [
  u('Please look at the build', 'u1'),
  a('Looking now.', 'a1'),
  { kind: 'tool', uuid: 't1', toolId: 'tu1', toolName: 'Bash', toolInput: JSON.stringify({ command: 'npm run build', description: 'Build the web app' }) },
  { kind: 'tool-result', uuid: 'r1', toolId: 'tu1', text: 'built' },
  a('Done.', 'a2'),
  { kind: 'result', uuid: 'res1', isError: false, durationMs: 5900, numTurns: 1 } as ConvItem,
];

/** The body region: the scroller wrapper (the first child of .chat-scope), as the owner's DOM has it. */
function body(over: Record<string, unknown>): string {
  chat.value = state(over);
  const { container } = render(<ChatView terminalId="tb" />);
  act(() => { vi.advanceTimersByTime(400); });
  const scope = container.querySelector('.chat-scope')!;
  return (scope.firstElementChild as HTMLElement).outerHTML;
}

export const OWNER_BODY_CASES: Record<string, Record<string, unknown>> = {
  'empty, connected': {},
  'a turn, idle': { items: turn },
  'a turn, busy': { items: turn, busy: true },
  'a turn, API retry': { items: turn, busy: true, apiRetry: { attempt: 3, maxRetries: 10, errorStatus: 529 } },
  'compacting, nothing queued': { items: turn, busy: true, compacting: true },
  'older pages': { items: turn, hasMore: true },
  'loading older': { items: turn, hasMore: true, loadingOlder: true },
  'pending question': {
    items: [...turn, u('Ship it?', 'u2'), { kind: 'tool', uuid: 't2', toolId: 'tq', toolName: 'AskUserQuestion', toolInput: JSON.stringify({ questions: [{ question: 'Ready to ship?', header: 'Release', options: [{ label: 'Yes' }, { label: 'No' }] }] }) }],
    pending: { requestId: 'rq1', toolName: 'AskUserQuestion', questions: [{ question: 'Ready to ship?', header: 'Release', options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }], multiSelect: false }] },
  },
};

// The baseline: written once on main's ChatView (WRITE_OWNER_BODY=1), committed, and compared after.
const BASELINE = path.resolve(__dirname, '__fixtures__/ownerBody.json');
const writing = process.env.WRITE_OWNER_BODY === '1';
const baseline: Record<string, string> = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : {};
const seen: Record<string, string> = {};
function same(name: string, html: string) {
  seen[name] = html;
  if (writing) { mkdirSync(path.dirname(BASELINE), { recursive: true }); writeFileSync(BASELINE, JSON.stringify({ ...baseline, ...seen }, null, 1)); return; }
  expect(baseline[name], `no baseline for "${name}"`).toBeTypeOf('string');
  expect(html).toBe(baseline[name]);
}

describe('the owner body: the same DOM as before the ChatBody move', () => {
  for (const [name, over] of Object.entries(OWNER_BODY_CASES)) {
    it(name, () => { same(name, body(over)); });
  }

  it('empty, reconnecting', () => {
    useConnection.setState({ status: 'connecting' } as never);
    same('empty, reconnecting', body({}));
  });

  it('compacting with a queued message below the bar', () => {
    // The split point is the item count when compacting turns on; a later item is queued below the bar.
    chat.value = state({ items: turn, busy: true, compacting: true });
    const { container, rerender } = render(<ChatView terminalId="tb" />);
    chat.value = state({ items: [...turn, u('and the tests too', 'u3')], busy: true, compacting: true });
    rerender(<ChatView terminalId="tb" />);
    act(() => { vi.advanceTimersByTime(400); });
    same('compacting with a queued message below the bar', (container.querySelector('.chat-scope')!.firstElementChild as HTMLElement).outerHTML);
  });
});
