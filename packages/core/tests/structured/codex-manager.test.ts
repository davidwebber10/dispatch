// packages/core/tests/structured/codex-manager.test.ts
// Reuses the Claude structured-manager test patterns (a fake process, wait-for-event helpers)
// against a fake `codex app-server` speaking real JSON-RPC 2.0 frames — proving the manager
// spawns, streams Claude-shaped events, captures the ThreadId, and drives the approval membrane.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexStructuredSessionManager } from '../../src/structured/codex-manager.js';
import { QuestionRules, setQuestionRules } from '../../src/structured/question-rules.js';

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-codex-app-server.mjs');
const spawnFake = (m: CodexStructuredSessionManager, id: string, opts: any = {}) =>
  m.spawn(id, { command: process.execPath, args: [fake], workDir: process.cwd(), ...opts });

function waitForEvent(m: CodexStructuredSessionManager, id: string, pred: (e: any) => boolean, timeoutMs = 8000): Promise<any> {
  return new Promise((resolve, reject) => {
    const buffered = m.getEvents(id).find(pred);
    if (buffered) { resolve(buffered); return; }
    const t = setTimeout(() => { m.off('event', on); reject(new Error('timeout')); }, timeoutMs);
    const on = (eid: string, e: any) => { if (eid === id && pred(e)) { clearTimeout(t); m.off('event', on); resolve(e); } };
    m.on('event', on);
  });
}

function waitForManagerEvent(m: CodexStructuredSessionManager, event: string, id: string, timeoutMs = 5000): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { m.off(event, on); reject(new Error(`timeout waiting for '${event}'`)); }, timeoutMs);
    const on = (eid: string, ...rest: any[]) => { if (eid === id) { clearTimeout(t); m.off(event, on); resolve(rest); } };
    m.on(event, on);
  });
}

let m: CodexStructuredSessionManager;
beforeEach(() => { m = new CodexStructuredSessionManager(); });
afterEach(() => { m.killAll(); });

it('captures the ThreadId as the session id and emits a system/init with the model', async () => {
  const session = waitForManagerEvent(m, 'session', 't1');
  spawnFake(m, 't1');
  const [sessionId] = await session;
  expect(sessionId).toBe('thread-fake-1');
  expect(m.getSessionId('t1')).toBe('thread-fake-1');
  const init = await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  expect(init.model).toBe('gpt-5.6-sol');
});

it('streams a turn: synthetic user echo + assistant deltas + a result footer, and settles idle', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const idle = waitForManagerEvent(m, 'idle', 't1');
  m.sendMessage('t1', 'stream please');
  await idle;
  const events = m.getEvents('t1');
  // Synthetic user echo (reproduces the Claude manager's behavior).
  expect(events.some((e: any) => e.type === 'user' && e.message?.content?.[0]?.text === 'stream please')).toBe(true);
  // Assistant text arrived as Anthropic stream_event deltas.
  const deltas = events.filter((e: any) => e.type === 'stream_event' && e.event?.type === 'content_block_delta').map((e: any) => e.event.delta.text);
  expect(deltas.join('')).toBe('Hello world');
  expect(events.some((e: any) => e.type === 'stream_event' && e.event?.type === 'message_start')).toBe(true);
  // Turn boundary → a result footer.
  expect(events.some((e: any) => e.type === 'result' && e.subtype === 'codex_turn')).toBe(true);
});

it('an escalating thread surfaces a file-change approval as pending; allow completes the turn', async () => {
  spawnFake(m, 't1', { escalate: true });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const permission = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'please approve the write');
  const [pending] = await permission;
  expect(pending.toolName).toBe('ApplyPatch');
  expect(pending.input.file_path).toBe('/tmp/hello.txt'); // recovered from the cached item/started
  expect(m.getPending('t1')).not.toBeNull();

  // Answering allow sends the Codex accept envelope; the fake then completes the turn.
  const idle = waitForManagerEvent(m, 'idle', 't1');
  const resolved = waitForManagerEvent(m, 'resolved', 't1');
  const ok = m.answerPermission('t1', pending.requestId, { behavior: 'allow' });
  expect(ok).toBe(true);
  await resolved;
  await idle;
  expect(m.getPending('t1')).toBeNull();
  // The completed file-change surfaced as a tool_result.
  expect(m.getEvents('t1').some((e: any) => e.type === 'user' && e.message?.content?.[0]?.type === 'tool_result')).toBe(true);
});

it('an autonomous (non-escalating) thread AUTO-APPROVES the file-change without surfacing it', async () => {
  spawnFake(m, 't1'); // escalate defaults to false
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  let surfaced = false;
  m.on('permission', (eid: string) => { if (eid === 't1') surfaced = true; });
  const idle = waitForManagerEvent(m, 'idle', 't1');
  m.sendMessage('t1', 'approve this write autonomously');
  await idle; // the fake only completes the turn AFTER receiving the auto-approval response
  expect(surfaced).toBe(false);
  expect(m.getPending('t1')).toBeNull();
});

it('resume backfills prior history from thread/read before going live', async () => {
  spawnFake(m, 't1', { resumeId: 'thread-existing-9' });
  await waitForEvent(m, 't1', (e) => e.type === 'assistant' && e.message?.content?.[0]?.text === 'earlier answer');
  const events = m.getEvents('t1');
  expect(events.some((e: any) => e.type === 'user' && e.message?.content === 'earlier question')).toBe(true);
});

// --- Task 7: turn-end status truth for Codex + the Task 5 review addition (a Codex idle turn
// must persist its OWN completed agentMessage text as the outcome summary, never the generic
// Claude-ring walk — which on Codex returns either nothing or STALE text backfilled from a
// prior resume, since a live Codex turn never produces a whole `assistant` text event).

it('idle carries the turn\'s own completed agentMessage text as `summary`', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const idle = waitForManagerEvent(m, 'idle', 't1');
  m.sendMessage('t1', 'stream please');
  const [detail] = await idle;
  expect(detail).toMatchObject({ declared: false, summary: 'Hello world' });
});

it('idle summary reflects the CURRENT turn, not stale text backfilled from a resumed session', async () => {
  spawnFake(m, 't1', { resumeId: 'thread-existing-9' });
  // Backfill lands first — the ring now holds a whole `assistant` text event ('earlier
  // answer') that the OLD Claude-ring-walk heuristic would latch onto forever, since a live
  // Codex turn never produces another event of that exact shape.
  await waitForEvent(m, 't1', (e) => e.type === 'assistant' && e.message?.content?.[0]?.text === 'earlier answer');
  const idle = waitForManagerEvent(m, 'idle', 't1');
  m.sendMessage('t1', 'stream please');
  const [detail] = await idle;
  expect(detail.summary).toBe('Hello world'); // this turn's own text
  expect(detail.summary).not.toContain('earlier answer'); // NOT the stale backfilled text
});

// --- declared status (report_status) precedence over the text heuristic -----------------
//
// Mirrors the Claude manager's declared-status tests in manager.test.ts. noteDeclaredStatus
// stores a per-turn declaration consumed ONCE at the turn boundary (settleTurn); with nothing
// declared, settleTurn falls back to the translator's looksLikeQuestion heuristic. Only the
// heuristic half was covered before this; these exercise the two DECLARED branches, which are
// reachable in production (report_status is taught to Codex threads too).

it("declared needs_you: noteDeclaredStatus wins over the text heuristic and emits 'needs-help' (not inferred)", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  m.noteDeclaredStatus('t1', { state: 'needs_you', summary: 'blocked on a decision', ask: 'Which provider?' });
  const needsHelpP = waitForManagerEvent(m, 'needs-help', 't1');
  // Default closing text ('Hello world') reads as a plain completion, not a question — the
  // DECLARATION must still win.
  m.sendMessage('t1', 'stream please');
  const [detail] = await needsHelpP;
  expect(detail).toEqual({ ask: 'Which provider?', summary: 'blocked on a decision', inferred: false });
});

it('declared needs_you with no `ask` falls back to the summary', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  m.noteDeclaredStatus('t1', { state: 'needs_you', summary: 'need a decision' });
  const needsHelpP = waitForManagerEvent(m, 'needs-help', 't1');
  m.sendMessage('t1', 'stream please');
  const [detail] = await needsHelpP;
  expect(detail.ask).toBe('need a decision');
  expect(detail.summary).toBe('need a decision');
});

it("declared done: noteDeclaredStatus wins over the text heuristic and emits 'idle', even when the closing text reads as a question", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  m.noteDeclaredStatus('t1', { state: 'done', summary: 'shipped it' });
  const idleP = waitForManagerEvent(m, 'idle', 't1');
  let sawNeedsHelp = false;
  const onNeedsHelp = (eid: string) => { if (eid === 't1') sawNeedsHelp = true; };
  m.on('needs-help', onNeedsHelp);
  // The fake's turn/start closes with a QUESTION when the input contains "needs a decision" —
  // this is the ordering test: it must fail if the heuristic were checked before the declaration.
  m.sendMessage('t1', 'this needs a decision from you');
  const [detail] = await idleP;
  m.off('needs-help', onNeedsHelp);
  expect(sawNeedsHelp).toBe(false);
  // `state: 'done'` — same new field the Claude manager's result handler carries; the two
  // shapes must stay identical or server.ts's shared 'idle' listener writes inconsistent data.
  expect(detail).toEqual({ declared: true, state: 'done', summary: 'Rewired the rail. Does that look right to you?' });
});

it("declared blocked: falls through to 'idle' carrying state + blocker, same shape the Claude manager emits", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  m.noteDeclaredStatus('t1', { state: 'blocked', summary: 'waiting on Agent B', blocker: 'Agent B' });
  const idleP = waitForManagerEvent(m, 'idle', 't1');
  let sawNeedsHelp = false;
  const onNeedsHelp = (eid: string) => { if (eid === 't1') sawNeedsHelp = true; };
  m.on('needs-help', onNeedsHelp);
  m.sendMessage('t1', 'stream please');
  const [detail] = await idleP;
  m.off('needs-help', onNeedsHelp);
  expect(sawNeedsHelp).toBe(false);
  expect(detail).toEqual({ declared: true, state: 'blocked', blocker: 'Agent B', summary: 'Hello world' });
});

it('interrupt asks the server to end the turn (settles idle)', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  // Kick a turn so a currentTurnId exists to interrupt.
  // The send fires 'busy' at once; the turn/started notification fires it again with the turn's id. Before that one
  // there is nothing to interrupt.
  let turnId: string | undefined;
  m.on('busy', (_id: string, detail?: { turnId?: string }) => { turnId ??= detail?.turnId; });
  m.sendMessage('t1', 'hang'); // a turn that never ends by itself: only the interrupt can settle it
  await vi.waitFor(() => expect(turnId).toBeDefined(), { timeout: 5000, interval: 5 });
  const idle = waitForManagerEvent(m, 'idle', 't1');
  expect(m.interrupt('t1')).toBe(true);
  await idle;
});

it('an interrupt that arrives after the turn ended still settles idle', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const ended = waitForManagerEvent(m, 'idle', 't1');
  m.sendMessage('t1', 'stream');
  await ended;
  const again = waitForManagerEvent(m, 'idle', 't1'); // the second turn/completed of the same turn
  expect(m.interrupt('t1')).toBe(true);
  await again;
});

it('the real manager records exactly one turn despite send and turn-start busy signals', async () => {
  const { default: Database } = await import('better-sqlite3');
  const { initSchema } = await import('../../src/db/schema.js');
  const sessions = await import('../../src/db/sessions.js');
  const terminals = await import('../../src/db/terminals.js');
  const { attachUsageRecorder } = await import('../../src/analytics/recorder.js');
  const db = new Database(':memory:');
  initSchema(db);
  sessions.create(db, { id: 'p', provider: 'codex', name: 'P', workingDir: '/tmp' });
  terminals.create(db, { id: 't1', sessionId: 'p', type: 'codex', label: 'C' });
  attachUsageRecorder(m, { db });
  try {
    spawnFake(m, 't1');
    await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
    const idle = waitForManagerEvent(m, 'idle', 't1');
    m.sendMessage('t1', 'stream please');
    await idle;
    const rows = db.prepare('SELECT * FROM usage_turns').all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ model: 'gpt-5.6-sol', input_tokens: 60, cache_read_tokens: 20, output_tokens: 20, outcome: 'idle' });
  } finally { db.close(); }
});

it('announces the new process number when the shared app-server restarts', async () => {
  const oldPid = spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const restarted = waitForManagerEvent(m, 'process-restarted', 't1');
  process.kill(oldPid, 'SIGKILL');
  const [newPid] = await restarted;
  expect(typeof newPid).toBe('number');
  expect(newPid).toBeGreaterThan(0);
  expect(newPid).not.toBe(oldPid);
});

// W1-D (stall watchdog): the time of the last frame that entered the ring.
it('lastFrameAt moves when a frame arrives', async () => {
  expect(m.lastFrameAt('t1')).toBeUndefined(); // no session
  const before = Date.now();
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const first = m.lastFrameAt('t1')!;
  expect(first).toBeGreaterThanOrEqual(before);
  await new Promise((r) => setTimeout(r, 15));
  expect(m.lastFrameAt('t1')).toBe(first); // no frame, no move
  const idle = waitForManagerEvent(m, 'idle', 't1');
  m.sendMessage('t1', 'stream please');
  await idle;
  expect(m.lastFrameAt('t1')!).toBeGreaterThan(first);
  m.kill('t1');
  expect(m.lastFrameAt('t1')).toBeUndefined();
});

// A server's question whose title has the bare tool name, from a server that gives its tools a service prefix,
// while another call of that server is open (structured/elicitation.ts questionTool). Same rules as Claude Code.
describe("a server question with the bare tool name", () => {
  const SLIDES = 'gtitled suite update_presentation slides_update_presentation slides_read_slide_page';
  let log: string;
  beforeEach(() => { log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-question-')), 'log'); });
  afterEach(() => {
    setQuestionRules(null);
    m.killAll(); // the fake still writes its log until it is gone
    fs.rmSync(path.dirname(log), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const start = async (opts: any = {}) => {
    spawnFake(m, 't1', { env: { CODEX_FAKE_LOG: log }, ...opts });
    await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  };
  const answers = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.response === 'mcpServer/elicitation/request').map((l) => l.result);

  it('no card in a thread that runs tools without asking', async () => {
    await start();
    let shown = false;
    m.on('permission', () => { shown = true; });
    const idle = waitForManagerEvent(m, 'idle', 't1');
    m.sendMessage('t1', SLIDES);
    await idle;
    expect(shown).toBe(false);
    expect(answers()).toEqual([{ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' }, _meta: null }]);
  });

  it('the card stays when the bare name fits two open tools', async () => {
    await start();
    const permission = waitForManagerEvent(m, 'permission', 't1');
    m.sendMessage('t1', 'gtitled suite send_message gmail_send_message chat_send_message');
    expect((await permission)[0]).toMatchObject({ toolName: 'mcp__suite__*', question: { tool: null } });
  });

  it('a refused tool is refused', async () => {
    const checked: string[] = [];
    await start({ toolPolicy: (name: string) => { checked.push(name); return name === 'mcp__suite__slides_update_presentation' ? { allow: false, message: 'no' } : { allow: true }; } });
    const idle = waitForManagerEvent(m, 'idle', 't1');
    m.sendMessage('t1', SLIDES);
    await idle;
    expect(checked).toEqual(['mcp__suite__slides_update_presentation']);
    expect(answers()).toEqual([{ action: 'accept', content: { approval_choice: 'DENY_ONCE' }, _meta: null }]);
  });

  it('a thread that asks gets a card that names the real tool; "Always allow" keeps a rule of that one tool', async () => {
    let saved: string | null = null;
    const rules = new QuestionRules(() => saved, (v) => { saved = v; });
    setQuestionRules(rules);
    await start({ escalate: true });
    const permission = waitForManagerEvent(m, 'permission', 't1');
    m.sendMessage('t1', SLIDES);
    const [pending] = await permission;
    expect(pending).toMatchObject({ toolName: 'mcp__suite__slides_update_presentation', input: { documentId: 'd1' }, question: { server: 'suite', tool: 'slides_update_presentation' } });
    expect(m.answerPermission('t1', pending.requestId, { behavior: 'allow', always: true })).toBe(true);
    expect(rules.list()).toMatchObject([{ server: 'suite', tool: 'slides_update_presentation' }]);
  });

  it.each([
    ['send_message gmail_send_message chat_send_message?', 'gmail_send_message'],
    ['update_doc docs_update_doc update_doc?', 'docs_update_doc'],
  ])('a call that still waits on its own permission card does not count (%s)', async (calls, tool) => {
    await start({ escalate: true });
    const first = waitForManagerEvent(m, 'permission', 't1');
    m.sendMessage('t1', `gtitled suite ${calls}`);
    const [own] = await first;
    expect(own.question).toBeUndefined();
    // The question comes while that card is still open.
    await vi.waitFor(() => expect(m.hasWaitingPermission('t1')).toBe(true));
    const second = waitForManagerEvent(m, 'permission', 't1');
    m.answerPermission('t1', own.requestId, { behavior: 'deny', message: '' });
    expect((await second)[0]).toMatchObject({ toolName: `mcp__suite__${tool}`, input: { documentId: 'd1' }, question: { tool } });
  });

  // Two identical calls that both wait: each approval is for its own call, so neither of them counts.
  it.each([
    ['send_message gmail_send_message?? gmail_send_message?? chat_send_message', 'chat_send_message'],
    ['update_doc update_doc?? update_doc?? docs_update_doc', 'docs_update_doc'],
    ['update_doc docs_update_doc?? docs_update_doc?? google_docs_update_doc', 'google_docs_update_doc'],
  ])('two identical calls that both wait on their own cards do not count (%s)', async (calls, tool) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    let saved: string | null = null;
    const rules = new QuestionRules(() => saved, (v) => { saved = v; });
    setQuestionRules(rules);
    try {
      await start({ escalate: true });
      const cards: any[] = [];
      m.on('permission', (_id, p) => cards.push(p));
      m.sendMessage('t1', `gtitled suite ${calls}`);
      // The question comes while both of those cards are open.
      await vi.waitFor(() => expect(log.mock.calls.some((c) => String(c[0]).includes('shown to the person'))).toBe(true));
      for (const n of [1, 2]) m.answerPermission('t1', cards[n - 1].requestId, { behavior: 'deny', message: '' });
      expect(cards).toHaveLength(3);
      expect(cards[0].requestId).not.toBe(cards[1].requestId);
      expect(cards[2]).toMatchObject({ toolName: `mcp__suite__${tool}`, input: { documentId: 'd3' }, question: { tool } });
      m.answerPermission('t1', cards[2].requestId, { behavior: 'allow', always: true });
      expect(rules.list()).toMatchObject([{ server: 'suite', tool }]);
    } finally { log.mockRestore(); }
  });
});
