// Regression test for the "Open Dispatch chat freezes with no visible question" bug:
// when the COORDINATOR itself calls AskUserQuestion, its CLI blocks on stdin until answered.
// That pending is NOT a Need (isStructuredWorker excludes coordinators) and useNeedsSync never
// fetches it — so the ConversationStream MUST surface it inline (mirroring the agent ChatView),
// or the chat silently stops responding. These tests assert that inline surface + its wiring.
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import type { ConvItem, PendingPermission } from '../../../api/types';
import { useOverseer } from '../store';
import { useProjects } from '../../../stores/projects';
import { ConversationStream } from './Stream';
import { setFoldsOpenForTest } from '../../tabs/chat/timeline/activityFold';
import { setToolLookForTest as pinToolLook } from '../../tabs/chat/timeline/toolLook';
import { beforeAll as pinBeforeAll, afterAll as pinAfterAll } from 'vitest';
// These tests read the markup of the look shipped before G (raw tool names, "Read ×2"). G is the
// default now (toolLook.ts); toolLook.test.tsx tests the same behaviors on G's rows.
pinBeforeAll(() => pinToolLook('current'));
pinAfterAll(() => pinToolLook(null));

// jsdom lacks the observers + scroll APIs the MessageScroller primitive touches.
beforeAll(() => {
  class Noop { observe() {} unobserve() {} disconnect() {} }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = Noop;
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = Noop;
  Element.prototype.scrollTo = Element.prototype.scrollTo || (() => {});
  Element.prototype.scrollIntoView = Element.prototype.scrollIntoView || (() => {});
});

beforeEach(() => {
  // A tool strip folds under one row (activityFold.tsx); these tests read the rows inside it.
  setFoldsOpenForTest(true);
  // ConversationStream now gates coordinator fields on activeId === coordinatorProject
  // (the cross-tab bleed fix) — tests must set the viewed project to match, or the
  // gating (correctly) blanks the stream as belonging to another project.
  useProjects.setState({ activeId: 'proj-1' });
  useOverseer.setState({
    coordinatorId: 'coord-1',
    coordinatorProject: 'proj-1',
    coordinatorItems: [],
    coordinatorBusy: false,
    coordinatorPending: null,
    coordinatorAnswer: () => {},
  });
});

afterEach(cleanup);

const askPending = (): PendingPermission => ({
  requestId: 'req-1',
  toolName: 'AskUserQuestion',
  input: {},
  questions: [
    { question: 'Have you finished logging in to Salsify?', header: 'Salsify login', options: ['Yes, logged in', 'Not yet'], multiSelect: false },
  ],
});

describe('ConversationStream — coordinator AskUserQuestion surfaced inline', () => {
  it('renders the coordinator\'s pending question with its options', () => {
    useOverseer.setState({ coordinatorPending: askPending() });
    render(<ConversationStream />);
    expect(screen.getByText('Have you finished logging in to Salsify?')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Yes, logged in/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Not yet/ })).toBeInTheDocument();
  });

  it('answering an option and submitting calls the coordinator\'s answer() (unblocks the CLI)', () => {
    const answer = vi.fn();
    useOverseer.setState({ coordinatorPending: askPending(), coordinatorAnswer: answer });
    render(<ConversationStream />);
    fireEvent.click(screen.getByRole('button', { name: /Yes, logged in/ }));
    expect(answer).not.toHaveBeenCalled(); // no auto-submit on tap
    fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
    expect(answer).toHaveBeenCalledWith({ 'Have you finished logging in to Salsify?': 'Yes, logged in' });
  });

  it('the card\'s Discuss and Dismiss reach the coordinator\'s reply and deny', async () => {
    const reply = vi.fn().mockResolvedValue(undefined);
    const deny = vi.fn().mockResolvedValue(undefined);
    useOverseer.setState({ coordinatorPending: askPending(), coordinatorReply: reply, coordinatorDeny: deny });
    render(<ConversationStream />);
    fireEvent.click(screen.getByRole('button', { name: 'Discuss' }));
    fireEvent.change(screen.getByLabelText('Discuss the question'), { target: { value: 'Not sure what you need' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(reply).toHaveBeenCalledWith('Not sure what you need');
    cleanup(); // a reply locks the card, so Dismiss gets a fresh one
    render(<ConversationStream />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(deny).toHaveBeenCalledWith('dismiss');
  });

  it('renders no question card when nothing is pending', () => {
    render(<ConversationStream />);
    expect(screen.queryByText('Have you finished logging in to Salsify?')).not.toBeInTheDocument();
  });
});

// Regression test for the actual reported bug: answering the coordinator's own AskUserQuestion
// used to make it disappear from the conversation entirely — clearing coordinatorPending
// unmounts the live <AskQuestionCard> above, and (before this fix) nothing in the transcript
// ever took its place, since the old stream adapter silently dropped AskUserQuestion tool_use/
// tool_result pairs. This reproduces the POST-answer state (pending cleared, the durable
// tool_result now in the transcript) and asserts the question stays
// visible as a collapsed record instead of vanishing.
describe('ConversationStream — answered AskUserQuestion stays visible (regression)', () => {
  it('shows a collapsed summary once the pending question resolves, instead of nothing', () => {
    const items: ConvItem[] = [
      {
        kind: 'tool', toolId: 'tu-1', toolName: 'AskUserQuestion',
        toolInput: JSON.stringify({ questions: [{ question: 'Have you finished logging in to Salsify?', header: 'Salsify login', options: ['Yes, logged in', 'Not yet'] }] }),
      },
      { kind: 'tool-result', toolId: 'tu-1', text: 'Your questions have been answered: "Have you finished logging in to Salsify?"="Yes, logged in". You can now continue with these answers in mind.' },
    ];
    useOverseer.setState({ coordinatorPending: null, coordinatorItems: items });
    render(<ConversationStream />);
    // The interactive live card (with its clickable options) is gone...
    expect(screen.queryByRole('button', { name: /Yes, logged in/ })).not.toBeInTheDocument();
    // ...but the question itself is still visible — collapsed, with its answer — not vanished.
    expect(screen.getByText(/Have you finished logging in to Salsify\?/)).toBeInTheDocument();
    expect(screen.getByText(/Yes, logged in/)).toBeInTheDocument();
  });

  it('expanding the collapsed record reveals the full question, options, and the one chosen', () => {
    const items: ConvItem[] = [
      { kind: 'tool', toolId: 'tu-2', toolName: 'AskUserQuestion', toolInput: JSON.stringify({ questions: [{ question: 'Deploy to prod?', options: ['Yes', 'No'] }] }) },
      { kind: 'tool-result', toolId: 'tu-2', text: 'Your questions have been answered: "Deploy to prod?"="Yes". You can now continue with these answers in mind.' },
    ];
    useOverseer.setState({ coordinatorPending: null, coordinatorItems: items });
    render(<ConversationStream />);
    // "No" (the unselected option) only shows once the record is expanded.
    expect(screen.queryByText('No')).not.toBeInTheDocument();
    // `hidden: true`: with no question pending, ConversationStream's paint gate keeps the
    // scroller `visibility: hidden` until a real IntersectionObserver settles it — which jsdom
    // never fires — so the (very much present) toggle button is accessibility-hidden here.
    // Text-targeted: visibility:hidden strips accessible NAMES, so a name-scoped role query
    // can't work under the gate — and a bare role query now matches the Load-earlier button
    // too. Click the summary text; it bubbles to the toggle button.
    fireEvent.click(screen.getByText(/Deploy to prod/));
    expect(screen.getByText('No')).toBeInTheDocument();
  });

  it('still shows nothing while the question is genuinely still pending (no tool_result yet)', () => {
    const items: ConvItem[] = [
      { kind: 'tool', toolId: 'tu-3', toolName: 'AskUserQuestion', toolInput: JSON.stringify({ questions: [{ question: 'Which env?', options: ['staging', 'prod'] }] }) },
    ];
    useOverseer.setState({ coordinatorPending: null, coordinatorItems: items });
    render(<ConversationStream />);
    expect(screen.queryByText('Which env?')).not.toBeInTheDocument();
  });
});

// Regression test: the coordinator's own stream used to render a "Control Plane" name label
// above every message, which is redundant — every turn in this view is inherently the
// coordinator's own. The label was removed (only the timestamp header remains); this locks
// that in without touching the agent ChatView's UserBubble "via {name}" badge, which stays
// (it distinguishes a coordinator-relayed message from a human's own direct one).
describe('ConversationStream — coordinator message header', () => {
  it('renders the message body without a redundant coordinator name label', () => {
    useOverseer.setState({
      coordinatorItems: [{ kind: 'assistant', text: 'Stage deploy failed and rolled back cleanly.' }],
    });
    render(<ConversationStream />);
    expect(screen.getByText('Stage deploy failed and rolled back cleanly.')).toBeInTheDocument();
    expect(screen.queryByText('Control Plane')).not.toBeInTheDocument();
  });
});

// The overseer's older-history paging is otherwise scroll-triggered only (onViewportScroll's
// near-top check + the bootstrap's no-overflow case), and the scroll trigger has been observed
// sticking in the field (unstuck only by a window resize) — stranding hasMore:true history.
// ChatView gained an explicit LoadEarlierButton in 0b8e106; this is the Control Plane's parity.
describe('ConversationStream — Load earlier messages button', () => {
  it('is hidden for a project with no coordinator yet (the setup card): there is nothing to page', () => {
    const loadOlder = vi.fn();
    useOverseer.setState({ coordinatorId: null, setupNeeded: true, coordinatorItems: [], coordinatorHasMore: true, coordinatorLoadingOlder: false, coordinatorLoadOlder: loadOlder });
    render(<ConversationStream />);
    expect(screen.queryByText('Load earlier messages')).not.toBeInTheDocument();
    expect(loadOlder).not.toHaveBeenCalled();
  });

  it('renders when older history exists and pages on click', () => {
    const loadOlder = vi.fn();
    useOverseer.setState({
      coordinatorItems: [{ kind: 'assistant', text: 'newest turn' }],
      coordinatorHasMore: true,
      coordinatorLoadingOlder: false,
      coordinatorLoadOlder: loadOlder,
    });
    render(<ConversationStream />);
    // Text query: the paint gate keeps the scroller visibility:hidden in jsdom, which strips
    // accessible names — role+name queries can't see it (see the answered-question test).
    // BootstrapOlderPages may already have fired on mount (jsdom viewports never overflow),
    // so assert the click's INCREMENT, not an absolute count.
    const callsBeforeClick = loadOlder.mock.calls.length;
    fireEvent.click(screen.getByText('Load earlier messages'));
    expect(loadOlder.mock.calls.length).toBe(callsBeforeClick + 1);
  });

  it('is hidden while an older-page fetch is in flight (the pill owns that state)', () => {
    useOverseer.setState({
      coordinatorItems: [{ kind: 'assistant', text: 'newest turn' }],
      coordinatorHasMore: true,
      coordinatorLoadingOlder: true,
      coordinatorLoadOlder: vi.fn(),
    });
    render(<ConversationStream />);
    expect(screen.queryByText('Load earlier messages')).not.toBeInTheDocument();
  });

  it('is hidden once hasMore is exhausted', () => {
    useOverseer.setState({
      coordinatorItems: [{ kind: 'assistant', text: 'newest turn' }],
      coordinatorHasMore: false,
      coordinatorLoadingOlder: false,
      coordinatorLoadOlder: vi.fn(),
    });
    render(<ConversationStream />);
    expect(screen.queryByText('Load earlier messages')).not.toBeInTheDocument();
  });

  it('is hidden when the loaded coordinator belongs to ANOTHER project (cross-tab gate)', () => {
    useProjects.setState({ activeId: 'proj-OTHER' });
    useOverseer.setState({
      coordinatorItems: [{ kind: 'assistant', text: 'newest turn' }],
      coordinatorHasMore: true,
      coordinatorLoadingOlder: false,
      coordinatorLoadOlder: vi.fn(),
    });
    render(<ConversationStream />);
    expect(screen.queryByText('Load earlier messages')).not.toBeInTheDocument();
  });
});

// API-retry visibility: during an outage the CLI retries 529s for minutes while the busy
// slot showed only "Working…" — reading as a dead session. The slot now names the retry.
describe('ConversationStream — API retry indicator', () => {
  it('replaces "Working…" with the retry status while a model call is being retried', () => {
    useOverseer.setState({
      coordinatorItems: [{ kind: 'assistant', text: 'a turn' }],
      coordinatorBusy: true,
      coordinatorApiRetry: { attempt: 3, maxRetries: 10, errorStatus: 529 },
    });
    render(<ConversationStream />);
    expect(screen.getByText(/API overloaded — retrying \(3\/10\)/)).toBeInTheDocument();
    expect(screen.queryByText('Working…')).not.toBeInTheDocument();
  });

  it('shows the plain Working indicator when no retry is in flight', () => {
    useOverseer.setState({
      coordinatorItems: [{ kind: 'assistant', text: 'a turn' }],
      coordinatorBusy: true,
      coordinatorApiRetry: null,
    });
    render(<ConversationStream />);
    expect(screen.getByText('Working…')).toBeInTheDocument();
  });

  it('names a non-529 status generically', () => {
    useOverseer.setState({
      coordinatorItems: [{ kind: 'assistant', text: 'a turn' }],
      coordinatorBusy: true,
      coordinatorApiRetry: { attempt: 1, maxRetries: 10, errorStatus: 500 },
    });
    render(<ConversationStream />);
    expect(screen.getByText(/API error 500 — retrying \(1\/10\)/)).toBeInTheDocument();
  });
});

// ---- Stream render parity: the new machinery/thinking/status/footer/notice branches ----
describe('ConversationStream — render parity messages', () => {
  it('renders a machinery message as tool rows', () => {
    useOverseer.setState({ coordinatorItems: [
      { kind: 'tool', toolId: 'b1', toolName: 'Bash', toolInput: JSON.stringify({ command: 'ls' }) },
      { kind: 'tool-result', toolId: 'b1', text: 'ok' },
    ] as ConvItem[] });
    render(<ConversationStream />);
    expect(screen.getByText('Bash')).toBeInTheDocument();
  });

  it('renders a report_status message as the StatusNotice card', () => {
    useOverseer.setState({ coordinatorItems: [
      { kind: 'tool', toolId: 'rs1', toolName: 'mcp__dispatch__report_status', toolInput: JSON.stringify({ state: 'blocked', summary: 'waiting on CI', blocker: 'run 42 pending' }) },
      { kind: 'tool-result', toolId: 'rs1', text: '{"ok":true}' },
    ] as ConvItem[] });
    render(<ConversationStream />);
    expect(screen.getByTestId('status-notice')).toBeInTheDocument();
    expect(screen.getByText('BLOCKED')).toBeInTheDocument();
    expect(screen.getByText('run 42 pending')).toBeInTheDocument();
  });

  it('renders thinking collapsed with its preview text', () => {
    useOverseer.setState({ coordinatorItems: [{ kind: 'thinking', text: 'weighing the options carefully' }] as ConvItem[] });
    render(<ConversationStream />);
    expect(screen.getByText(/weighing the options/)).toBeInTheDocument();
  });

  it('renders a result footer with cost and tokens', () => {
    useOverseer.setState({ coordinatorItems: [{ kind: 'result', costUsd: 0.5, tokensIn: 1000, tokensOut: 200, durationMs: 3000 }] as ConvItem[] });
    render(<ConversationStream />);
    expect(screen.getByText(/1,200 tok/)).toBeInTheDocument();
  });

  it('renders a background-task notice as a muted line', () => {
    useOverseer.setState({ coordinatorItems: [{ kind: 'notice', text: 'Background task finished (exit 0)' }] as ConvItem[] });
    render(<ConversationStream />);
    expect(screen.getByText('Background task finished (exit 0)')).toBeInTheDocument();
  });
});

// ---- compaction visibility: the stream shows the same bar the agent ChatView shows ----
describe('ConversationStream — compaction bar', () => {
  it('renders the Compacting bar while the coordinator compacts', () => {
    useOverseer.setState({ coordinatorCompacting: true } as never);
    render(<ConversationStream />);
    expect(screen.getByText(/Compacting context/)).toBeInTheDocument();
  });

  it('no bar when not compacting', () => {
    useOverseer.setState({ coordinatorCompacting: false } as never);
    render(<ConversationStream />);
    expect(screen.queryByText(/Compacting context/)).not.toBeInTheDocument();
  });
});

// ---- file links from machinery: open the tab, stay put (Jason's call 2026-09-01) ----
describe('ConversationStream — machinery file links', () => {
  it('View file opens the file tab in the project WITHOUT navigating away', async () => {
    const { api: apiClient } = await import('../../../api/client');
    const { useTabs } = await import('../../../stores/tabs');
    const { useUI } = await import('../../../stores/ui');
    const create = vi.spyOn(apiClient, 'createTerminal').mockResolvedValue({ id: 'ft-9' } as never);
    vi.spyOn(useTabs.getState(), 'loadTabs').mockResolvedValue(undefined as never);
    vi.spyOn(useTabs.getState(), 'openTab').mockImplementation(() => {});
    useTabs.setState({ byProject: {} } as never);
    const openTab = vi.spyOn(useUI.getState(), 'requestOpenTab');

    useOverseer.setState({ coordinatorItems: [
      { kind: 'tool', toolId: 'r1', toolName: 'Read', toolInput: JSON.stringify({ file_path: '/repo/notes.md' }), toolFile: '/repo/notes.md' },
      { kind: 'tool-result', toolId: 'r1', text: 'contents' },
    ] as ConvItem[] });
    render(<ConversationStream />);

    fireEvent.click(screen.getByText('Read'));            // expand the settled tool row
    fireEvent.click(screen.getByText('View file'));
    await vi.waitFor(() => expect(create).toHaveBeenCalledWith('proj-1', { type: 'file', label: 'notes.md', config: { path: '/repo/notes.md' } }));
    expect(openTab).not.toHaveBeenCalled();   // no navigation — stay put
    create.mockRestore();
  });
});
