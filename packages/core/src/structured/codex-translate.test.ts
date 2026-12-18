import { describe, it, expect } from 'vitest';
import { CodexTranslator, buildApprovalResponse, type TranslatedAction } from './codex-translate.js';
import * as fx from './codex-frames.fixture.js';
import { turnTextsFromEvents } from './manager.js';

/** Only the `event` payloads (drops session/busy/idle/approval control actions). */
function events(actions: TranslatedAction[]): any[] {
  return actions.filter((a) => a.kind === 'event').map((a) => (a as any).event);
}
const kinds = (actions: TranslatedAction[]) => actions.map((a) => a.kind);

describe('CodexTranslator — server → Claude-shaped stream', () => {
  it('thread/started → a session action carrying the ThreadId (the external_id)', () => {
    const t = new CodexTranslator();
    const out = t.translate(fx.threadStarted as any);
    expect(out).toEqual([{ kind: 'session', sessionId: (fx.threadStarted as any).params.thread.id }]);
  });

  it('turn/started → busy; turn/completed → a result footer + idle', () => {
    const t = new CodexTranslator();
    expect(kinds(t.translate(fx.turnStarted as any))).toEqual(['busy']);
    const done = t.translate(fx.turnCompleted as any);
    expect(kinds(done)).toEqual(['event', 'idle']);
    expect(events(done)[0]).toMatchObject({ type: 'result', subtype: 'codex_turn', is_error: false });
  });

  // --- Task 7: turn-end status truth for Codex (parity with the Claude manager's `result`
  // handler — see manager.ts). The translator has no report_status/declared awareness at
  // all (that lives on CodexSession in codex-manager.ts); it ONLY runs the text heuristic
  // against the last completed agentMessage's own prose, stashed at item/completed time.

  it('a turn whose last agent message asks a question ends in needs-help, not idle', () => {
    const t = new CodexTranslator();
    const actions = [
      ...t.translate({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'Rewired the rail. Does that look right to you?' } } }),
      ...t.translate({ method: 'turn/completed', params: {} }),
    ];
    expect(kinds(actions)).toContain('needs-help');
    expect(kinds(actions)).not.toContain('idle');
  });

  it('a turn whose last agent message reports completion ends idle', () => {
    const t = new CodexTranslator();
    const actions = [
      ...t.translate({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'Merged to main. 6 commits, all green.' } } }),
      ...t.translate({ method: 'turn/completed', params: {} }),
    ];
    expect(kinds(actions)).toContain('idle');
    expect(kinds(actions)).not.toContain('needs-help');
  });

  it('the stashed agent text does not leak into the NEXT turn once consumed', () => {
    const t = new CodexTranslator();
    // First turn ends on a question.
    t.translate({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'Does that look right to you?' } } });
    t.translate({ method: 'turn/completed', params: {} });
    // Second turn produces no agentMessage completion at all before its own boundary —
    // if the stash weren't cleared, the first turn's question would wrongly fire again.
    const actions = t.translate({ method: 'turn/completed', params: {} });
    expect(kinds(actions)).toContain('idle');
    expect(kinds(actions)).not.toContain('needs-help');
  });

  it('agentMessage deltas → message_start then a text content block streamed by deltas', () => {
    const t = new CodexTranslator();
    t.translate(fx.turnStarted as any); // establishes the turn
    const first = events(t.translate(fx.agentMsgDelta1 as any));
    // First delta lazily opens the stream: message_start, content_block_start(text), delta.
    expect(first[0]).toEqual({ type: 'stream_event', event: { type: 'message_start' } });
    expect(first[1]).toMatchObject({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } } });
    expect(first[2]).toMatchObject({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: (fx.agentMsgDelta1 as any).params.delta } } });
    // A second delta for the SAME item reuses the block — just another delta, no new start.
    const second = events(t.translate(fx.agentMsgDelta2 as any));
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: (fx.agentMsgDelta2 as any).params.delta } } });
  });

  // A view that missed the stream (a reconnect or a thread switch mid-reply) has no other way to
  // get the text: the ring holds deltas only. So the closing stop carries the whole text.
  it('a completed agentMessage closes its streamed block with the full text (final_text)', () => {
    const t = new CodexTranslator();
    t.translate(fx.turnStarted as any);
    t.translate(fx.agentMsgDelta1 as any);
    t.translate(fx.agentMsgDelta2 as any);
    const done = events(t.translate(fx.agentMsgCompleted as any));
    expect(done).toEqual([{ type: 'stream_event', event: { type: 'content_block_stop', index: 0, final_text: fx.agentMsgCompleted.params.item.text } }]);
  });

  // Only the stop: no start or delta, so the reducer's no-block path adds it and checks first that
  // the turn does not already show it (a REST page can hold a message that completed before it).
  it('a completed agentMessage that never streamed is sent as its own block stop with the full text', () => {
    const t = new CodexTranslator();
    t.translate(fx.turnStarted as any);
    const item = { ...fx.agentMsgCompleted.params.item, id: 'msg_whole', text: 'The whole reply.' };
    const out = events(t.translate({ method: 'item/completed', params: { ...fx.agentMsgCompleted.params, item } } as any));
    expect(out).toEqual([
      { type: 'stream_event', event: { type: 'message_start' } },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0, final_text: 'The whole reply.' } },
    ]);
    // The index is taken: a later block of the turn gets the next one.
    const next = events(t.translate({ method: 'item/reasoning/textDelta', params: { itemId: 'rs_9', delta: 'x', contentIndex: 0 } } as any));
    expect(next[0]).toMatchObject({ type: 'stream_event', event: { type: 'content_block_start', index: 1 } });
  });

  it('an empty completed agentMessage that never streamed renders nothing', () => {
    const t = new CodexTranslator();
    t.translate(fx.turnStarted as any);
    const item = { ...fx.agentMsgCompleted.params.item, id: 'msg_empty', text: '  ' };
    expect(events(t.translate({ method: 'item/completed', params: { ...fx.agentMsgCompleted.params, item } } as any))).toEqual([]);
  });

  it('reasoning textDelta → a streamed thinking block', () => {
    const t = new CodexTranslator();
    t.translate(fx.turnStarted as any);
    const frame = { method: 'item/reasoning/textDelta', params: { threadId: 'x', turnId: 'y', itemId: 'rs_1', delta: 'weighing options', contentIndex: 0 } };
    const out = events(t.translate(frame as any));
    expect(out[0]).toEqual({ type: 'stream_event', event: { type: 'message_start' } });
    expect(out[1]).toMatchObject({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } } });
    expect(out[2]).toMatchObject({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'weighing options' } } });
  });

  it('assistant text and reasoning in one turn get DISTINCT block indexes', () => {
    const t = new CodexTranslator();
    t.translate(fx.turnStarted as any);
    t.translate(fx.agentMsgDelta1 as any); // opens text at index 0
    const r = events(t.translate({ method: 'item/reasoning/textDelta', params: { itemId: 'rs_1', delta: 'x', contentIndex: 0 } } as any));
    // message_start already emitted, so reasoning just opens a new block at index 1.
    expect(r[0]).toMatchObject({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'thinking' } } });
  });

  it('a commandExecution item → assistant tool_use (start) then user tool_result (complete)', () => {
    const t = new CodexTranslator();
    const started = events(t.translate(fx.cmdStarted as any));
    expect(started[0]).toMatchObject({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Shell', id: (fx.cmdStarted as any).params.item.id }] } });
    expect(started[0].message.content[0].input).toMatchObject({ command: (fx.cmdStarted as any).params.item.command });
    const done = events(t.translate(fx.cmdCompleted as any));
    expect(done[0]).toMatchObject({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: (fx.cmdCompleted as any).params.item.id, is_error: false }] } });
    expect(done[0].message.content[0].content).toContain('RTK'); // the real captured stdout
  });

  it('a userMessage item is ignored (the manager synthesizes the echo instead)', () => {
    const t = new CodexTranslator();
    expect(t.translate(fx.userMessageStarted as any)).toEqual([]);
  });

  it('thread/tokenUsage/updated → a zero-content assistant usage event for the context bar', () => {
    const t = new CodexTranslator();
    t.translate(fx.turnStarted as any);
    const out = events(t.translate(fx.tokenUsage as any));
    const usage = (fx.tokenUsage as any).params.tokenUsage.last;
    expect(out[0]).toMatchObject({ type: 'assistant', message: { content: [], usage: { cache_read_input_tokens: usage.cachedInputTokens, output_tokens: usage.outputTokens } } });
    expect(out[0].message.usage.input_tokens).toBe(usage.inputTokens - usage.cachedInputTokens);
  });
});

// The complete texts of the last turn, for the owner-decisions capture (decision cards, Unit 3):
// on Codex the ring holds only deltas, and the full text arrives with each agentMessage item/completed.
describe('CodexTranslator — the complete texts of the last turn', () => {
  /** Another completed agentMessage of the same turn: the real frame, with its own item id and text. */
  const agentMsg = (id: string, text: string) => ({
    ...fx.agentMsgCompleted, params: { ...fx.agentMsgCompleted.params, item: { ...fx.agentMsgCompleted.params.item, id, text } },
  });
  const REPORT = 'The plan is ready.\n\n```owner-decisions\n[{"id":"LR-6"}]\n```';

  it('every completed agentMessage of the turn, in order and in full; the ring holds no whole text', () => {
    const t = new CodexTranslator();
    const ring = [
      fx.threadStarted, fx.turnStarted, fx.userMessageStarted, fx.agentMsgStarted, fx.agentMsgDelta1, fx.agentMsgDelta2,
      fx.agentMsgCompleted, fx.cmdStarted, fx.cmdCompleted, agentMsg('msg_2', REPORT), fx.tokenUsage, fx.turnCompleted,
    ].flatMap((f) => events(t.translate(f as any)));
    expect(t.lastTurnTexts()).toEqual([fx.agentMsgCompleted.params.item.text, REPORT]);
    // Why the Claude ring walk cannot serve Codex: the ring has deltas and tools, never a whole text.
    expect(turnTextsFromEvents(ring)).toEqual([]);
  });

  it('the last ENDED turn: a running turn does not replace it; the next end does; a turn with no message gives []', () => {
    const t = new CodexTranslator();
    for (const f of [fx.turnStarted, agentMsg('m1', 'first'), fx.turnCompleted]) t.translate(f as any);
    t.translate(fx.turnStarted as any);
    t.translate(agentMsg('m2', 'second') as any);
    expect(t.lastTurnTexts()).toEqual(['first']);
    t.translate(fx.turnCompleted as any);
    expect(t.lastTurnTexts()).toEqual(['second']);
    for (const f of [fx.turnStarted, fx.cmdStarted, fx.cmdCompleted, fx.turnCompleted]) t.translate(f as any);
    expect(t.lastTurnTexts()).toEqual([]);
  });
});

describe('CodexTranslator — approvals (the escalate/auto-allow membrane input)', () => {
  it('fileChange approval → a pending built from the cached item diff, with auto-approve accept', () => {
    const t = new CodexTranslator();
    t.translate(fx.fileChangeStarted as any); // caches the changes (approval params omit them)
    const out = t.translate(fx.fileChangeApproval as any);
    expect(out).toHaveLength(1);
    const a = out[0] as any;
    expect(a.kind).toBe('approval');
    expect(a.method).toBe('item/fileChange/requestApproval');
    expect(a.requestId).toBe((fx.fileChangeApproval as any).id);
    expect(a.alwaysSurface).toBe(false);
    expect(a.autoApprove).toEqual({ decision: 'accept' });
    expect(a.pending.toolName).toBe('ApplyPatch');
    expect(a.pending.input.file_path).toContain('hello.txt'); // recovered from the cached item
    expect(a.pending.input.changes[0].diff).toBe('hi\n');
  });

  // N4 (independent review of PR #47): codex-cli 0.156 sends `item/fileChange/patchUpdated`
  // { itemId, changes } when a patch's change list changes after item/started. The approval must
  // be checked against the LATEST list — a stale item/started list could omit a repo path.
  it('fileChange approval uses the change list from the latest item/fileChange/patchUpdated, not the stale item/started one', () => {
    const t = new CodexTranslator();
    t.translate({ method: 'item/started', params: { threadId: 'th', turnId: 'tu', item: { type: 'fileChange', id: 'fc-9', changes: [{ path: '/home/u/.codex/dispatch-coordinator/a.md', kind: { type: 'add' }, diff: 'a\n' }], status: 'inProgress' } } } as any);
    const upd = t.translate({ method: 'item/fileChange/patchUpdated', params: { threadId: 'th', turnId: 'tu', itemId: 'fc-9', changes: [
      { path: '/home/u/.codex/dispatch-coordinator/a.md', kind: { type: 'add' }, diff: 'a\n' },
      { path: '/repo/src/x.ts', kind: { type: 'update', move_path: null }, diff: 'x\n' },
    ] } } as any);
    expect(upd).toEqual([]); // bookkeeping only — nothing rendered
    const out = t.translate({ method: 'item/fileChange/requestApproval', id: 41, params: { threadId: 'th', turnId: 'tu', itemId: 'fc-9', startedAtMs: 1 } } as any);
    const a = out[0] as any;
    expect(a.pending.input.changes.map((c: any) => c.path)).toEqual(['/home/u/.codex/dispatch-coordinator/a.md', '/repo/src/x.ts']);
  });

  it('a patchUpdated for an item never seen still caches its changes for the approval', () => {
    const t = new CodexTranslator();
    t.translate({ method: 'item/fileChange/patchUpdated', params: { threadId: 'th', turnId: 'tu', itemId: 'fc-10', changes: [{ path: '/repo/y.ts', kind: { type: 'add' }, diff: 'y\n' }] } } as any);
    const out = t.translate({ method: 'item/fileChange/requestApproval', id: 42, params: { threadId: 'th', turnId: 'tu', itemId: 'fc-10', startedAtMs: 1 } } as any);
    expect((out[0] as any).pending.input.changes.map((c: any) => c.path)).toEqual(['/repo/y.ts']);
  });

  // Live-verified on codex-cli 0.156.1: under approvalPolicy 'on-request', EVERY MCP tool call is
  // gated behind an `mcpServer/elicitation/request` (_meta.codex_approval_kind 'mcp_tool_call'),
  // sent after item/started for the mcpToolCall. Answering it with an error = "user rejected MCP
  // tool call" — which is how a Codex coordinator lost spawn_agent entirely.
  it('an MCP tool-call elicitation → an approval named mcp__<server>__<tool>, paired to the in-progress mcpToolCall item', () => {
    const t = new CodexTranslator();
    t.translate({ method: 'item/started', params: { threadId: 'th', turnId: 'tu', item: { type: 'mcpToolCall', id: 'exec-1', server: 'dispatch', tool: 'spawn_agent', status: 'inProgress', arguments: { agentType: 'implementer' } } } } as any);
    const out = t.translate({ method: 'mcpServer/elicitation/request', id: 51, params: { threadId: 'th', turnId: 'tu', serverName: 'dispatch', mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: { agentType: 'implementer' } }, message: 'Allow the dispatch MCP server to run tool "spawn_agent"?', requestedSchema: { type: 'object', properties: {} } } } as any);
    expect(out).toHaveLength(1);
    const a = out[0] as any;
    expect(a.kind).toBe('approval');
    expect(a.method).toBe('mcpServer/elicitation/request');
    expect(a.pending.toolName).toBe('mcp__dispatch__spawn_agent');
    expect(a.pending.toolUseId).toBe('exec-1');
    expect(a.pending.input).toEqual({ agentType: 'implementer' });
    expect(a.alwaysSurface).toBe(false);
    expect(a.autoApprove).toEqual({ action: 'accept', content: {}, _meta: null });
  });

  it('an MCP tool-call elicitation with no matching item falls back to the tool named in the message', () => {
    const t = new CodexTranslator();
    const out = t.translate({ method: 'mcpServer/elicitation/request', id: 52, params: { threadId: 'th', turnId: 'tu', serverName: 'probe', mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: {} }, message: 'Allow the probe MCP server to run tool "ping"?', requestedSchema: { type: 'object', properties: {} } } } as any);
    expect((out[0] as any).pending.toolName).toBe('mcp__probe__ping');
  });

  it("a Google form for a call that had Codex's own approval gets a card id of its own: the first answer cannot resolve it", () => {
    const t = new CodexTranslator();
    t.translate({ method: 'turn/started', params: { threadId: 'th', turn: { id: 'tu' } } } as any);
    t.translate({ method: 'item/started', params: { threadId: 'th', turnId: 'tu', item: { type: 'mcpToolCall', id: 'exec-9', server: 'google-docs', tool: 'update_doc', status: 'inProgress', arguments: { documentId: 'd1' } } } } as any);
    const native = t.translate({ method: 'mcpServer/elicitation/request', id: 61, params: { threadId: 'th', turnId: 'tu', serverName: 'google-docs', mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: {} }, message: 'Allow the google-docs MCP server to run tool "update_doc"?', requestedSchema: { type: 'object', properties: {} } } } as any);
    const google = t.translate({ method: 'mcpServer/elicitation/request', id: 62, params: { threadId: 'th', turnId: 'tu', serverName: 'google-docs', mode: 'form', _meta: null, message: 'x', requestedSchema: { type: 'object', properties: { approval_choice: { type: 'string', enum: ['ALLOW_ONCE', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'] } }, required: ['approval_choice'] } } } as any);
    const a = native[0] as any;
    const g = google[0] as any;
    expect(g.pending.toolUseId).toBe('exec-9');
    expect(g.pending.requestId).not.toBe(a.pending.requestId);
    expect(g.pending.elicitation).toEqual({ field: 'approval_choice', allow: 'ALLOW_ONCE', deny: 'DENY_ONCE' });
    expect(g.autoApprove).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' }, _meta: null });
    expect(buildApprovalResponse('mcpServer/elicitation/request', { behavior: 'deny', message: 'no' }, g.pending)).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' }, _meta: null });
  });

  it("a server's question is about calls of its own turn: an earlier call that never ended is not a candidate; a null turnId means the turn that runs now", () => {
    const t = new CodexTranslator();
    const form = (turnId: string | null) => t.translate({ method: 'mcpServer/elicitation/request', id: 70, params: { threadId: 'th', turnId, serverName: 'google-docs', mode: 'form', _meta: null, message: 'x', requestedSchema: { type: 'object', properties: { approval_choice: { type: 'string', enum: ['ALLOW_ONCE', 'DENY_ONCE'] } } } } } as any);
    t.translate({ method: 'turn/started', params: { threadId: 'th', turn: { id: 'old' } } } as any);
    t.translate({ method: 'item/started', params: { threadId: 'th', turnId: 'old', item: { type: 'mcpToolCall', id: 'stale', server: 'google-docs', tool: 'update_doc', status: 'inProgress', arguments: { documentId: 'dOld' } } } } as any);
    t.translate({ method: 'turn/started', params: { threadId: 'th', turn: { id: 'new' } } } as any);
    // No call of this turn: still a card for the person, about no tool.
    expect((form('new')[0] as any).candidates).toEqual([]);
    expect((form(null)[0] as any).pending.question).toMatchObject({ server: 'google-docs', tool: null, kind: 'approval' });
    t.translate({ method: 'item/started', params: { threadId: 'th', turnId: 'new', item: { type: 'mcpToolCall', id: 'fresh', server: 'google-docs', tool: 'update_doc', status: 'inProgress', arguments: { documentId: 'd1' } } } } as any);
    expect((form('new')[0] as any).candidates).toEqual([{ id: 'fresh', toolName: 'mcp__google-docs__update_doc', input: { documentId: 'd1' } }]);
    expect((form(null)[0] as any).pending.toolUseId).toBe('fresh');
  });

  it("Codex's own approval is paired with the call of the tool its message names: a yes to a read never becomes consent for an edit", () => {
    const t = new CodexTranslator();
    t.translate({ method: 'turn/started', params: { threadId: 'th', turn: { id: 'tu' } } } as any);
    const started = (id: string, tool: string) => t.translate({ method: 'item/started', params: { threadId: 'th', turnId: 'tu', item: { type: 'mcpToolCall', id, server: 'google-docs', tool, status: 'inProgress', arguments: { documentId: 'd1' } } } } as any);
    const native = (id: number, tool: string) => t.translate({ method: 'mcpServer/elicitation/request', id, params: { threadId: 'th', turnId: 'tu', serverName: 'google-docs', mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: { documentId: 'd1' } }, message: `Allow the google-docs MCP server to run tool "${tool}"?`, requestedSchema: { type: 'object', properties: {} } } } as any)[0] as any;
    // A read, then an edit with the same arguments (the edit is the newest item).
    started('read-1', 'get_doc');
    started('edit-1', 'update_doc');
    const read = native(80, 'get_doc');
    expect(read.pending).toMatchObject({ toolName: 'mcp__google-docs__get_doc', toolUseId: 'read-1' });
    expect(read.exactItem).toBe(true);
    const edit = native(81, 'update_doc');
    expect(edit.pending).toMatchObject({ toolName: 'mcp__google-docs__update_doc', toolUseId: 'edit-1' });
    // A message that names a tool no call runs: the card and the policy see that tool, never another call's.
    const other = native(82, 'delete_doc');
    expect(other.pending).toMatchObject({ toolName: 'mcp__google-docs__delete_doc', toolUseId: expect.stringMatching(/^mcp-approval-/) });
    expect(other.pending.toolUseId).toBe(other.pending.requestId); // a row of its own, never another call's
    expect(other.exactItem).toBeUndefined();
  });

  it("Codex's own approval is never paired with a call of an ended turn while a new turn runs", () => {
    const t = new CodexTranslator();
    t.translate({ method: 'turn/started', params: { threadId: 'th', turn: { id: 'old' } } } as any);
    t.translate({ method: 'item/started', params: { threadId: 'th', turnId: 'old', item: { type: 'mcpToolCall', id: 'stale', server: 'google-docs', tool: 'update_doc', status: 'inProgress', arguments: { documentId: 'd1' } } } } as any);
    t.translate({ method: 'turn/completed', params: { threadId: 'th', turn: { id: 'old', status: 'interrupted' } } } as any);
    t.translate({ method: 'turn/started', params: { threadId: 'th', turn: { id: 'new' } } } as any);
    const out = t.translate({ method: 'mcpServer/elicitation/request', id: 83, params: { threadId: 'th', turnId: 'new', serverName: 'google-docs', mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: { documentId: 'd1' } }, message: 'Allow the google-docs MCP server to run tool "update_doc"?', requestedSchema: { type: 'object', properties: {} } } } as any)[0] as any;
    expect(out.pending.toolUseId).toMatch(/^mcp-approval-/);
    expect(out.pending.toolUseId).toBe(out.pending.requestId); // a row of its own, never the stale call's
    expect(out.exactItem).toBeUndefined();
  });

  it("a server's question after its turn ended has no candidate, with a null turnId or the old turn id", () => {
    const t = new CodexTranslator();
    const form = (turnId: string | null) => t.translate({ method: 'mcpServer/elicitation/request', id: 90, params: { threadId: 'th', turnId, serverName: 'google-docs', mode: 'form', _meta: null, message: 'x', requestedSchema: { type: 'object', properties: { approval_choice: { type: 'string', enum: ['ALLOW_ONCE', 'DENY_ONCE'] } } } } } as any);
    t.translate({ method: 'turn/started', params: { threadId: 'th', turn: { id: 'tu' } } } as any);
    t.translate({ method: 'item/started', params: { threadId: 'th', turnId: 'tu', item: { type: 'mcpToolCall', id: 'cut', server: 'google-docs', tool: 'update_doc', status: 'inProgress', arguments: { documentId: 'd1' } } } } as any);
    expect((form('tu')[0] as any).pending.toolUseId).toBe('cut');
    t.translate({ method: 'turn/completed', params: { threadId: 'th', turn: { id: 'tu', status: 'interrupted' } } } as any);
    expect((form(null)[0] as any).candidates).toEqual([]);
    expect((form('tu')[0] as any).pending.toolUseId).toBeUndefined();
  });

  it("any server's approval with no running call is still a card: it always surfaces, names no tool, and never auto-answers", () => {
    const t = new CodexTranslator();
    const out = t.translate({ method: 'mcpServer/elicitation/request', id: 63, params: { threadId: 'th', turnId: 'tu', serverName: 'acme', mode: 'form', _meta: null, message: 'x', requestedSchema: { type: 'object', properties: { approval_choice: { type: 'string', enum: ['ALLOW_ONCE', 'DENY_ONCE'] } } } } } as any);
    const a = out[0] as any;
    expect(a.alwaysSurface).toBe(true);
    expect(a.pending).toMatchObject({ requestId: expect.stringMatching(/^form:/), toolName: 'mcp__acme__*', overlap: true, question: { server: 'acme', tool: null, kind: 'approval' } });
  });

  it('a form asking for data is a card with its fields; the answer carries the values, checked', () => {
    const t = new CodexTranslator();
    const out = t.translate({ method: 'mcpServer/elicitation/request', id: 53, params: { threadId: 'th', turnId: 'tu', serverName: 'x', mode: 'form', _meta: null, message: 'What is your email?', requestedSchema: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'] } } } as any);
    const p = (out[0] as any).pending;
    expect(p.question).toMatchObject({ kind: 'form', message: 'What is your email?', fields: [{ name: 'email', type: 'string', required: true }] });
    expect(buildApprovalResponse('mcpServer/elicitation/request', { behavior: 'allow', content: { email: 'a@b.c' } }, p)).toEqual({ action: 'accept', content: { email: 'a@b.c' }, _meta: null });
    expect(buildApprovalResponse('mcpServer/elicitation/request', { behavior: 'allow', content: {} }, p)).toBeNull();
    expect(buildApprovalResponse('mcpServer/elicitation/request', { behavior: 'deny', message: '' }, p)).toEqual({ action: 'decline', _meta: null });
  });

  it('a question Dispatch cannot show (a URL) yields no action: the manager declines it with a notice', () => {
    const t = new CodexTranslator();
    expect(t.translate({ method: 'mcpServer/elicitation/request', id: 54, params: { threadId: 'th', turnId: 'tu', serverName: 'x', mode: 'url', _meta: null, message: 'Sign in', url: 'https://x' } } as any)).toEqual([]);
  });

  it('buildApprovalResponse maps an MCP tool-call decision to the elicitation envelope', () => {
    expect(buildApprovalResponse('mcpServer/elicitation/request', { behavior: 'allow' }, null)).toEqual({ action: 'accept', content: {}, _meta: null });
    expect(buildApprovalResponse('mcpServer/elicitation/request', { behavior: 'deny', message: 'no' }, null)).toEqual({ action: 'decline', content: null, _meta: null });
  });

  it('commandExecution approval → Shell pending + accept', () => {
    const t = new CodexTranslator();
    const frame = { method: 'item/commandExecution/requestApproval', id: 7, params: { itemId: 'exec-1', command: 'rm -rf /tmp/x', cwd: '/tmp' } };
    const a = t.translate(frame as any)[0] as any;
    expect(a.pending.toolName).toBe('Shell');
    expect(a.pending.input.command).toBe('rm -rf /tmp/x');
    expect(a.alwaysSurface).toBe(false);
    expect(a.autoApprove).toEqual({ decision: 'accept' });
  });

  it('requestUserInput → AskUserQuestion pending that ALWAYS surfaces', () => {
    const t = new CodexTranslator();
    const frame = {
      method: 'item/tool/requestUserInput', id: 3,
      params: { itemId: 'q-1', questions: [{ id: 'qid', header: 'Deploy?', question: 'Ship it?', options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }] },
    };
    const a = t.translate(frame as any)[0] as any;
    expect(a.alwaysSurface).toBe(true);
    expect(a.pending.toolName).toBe('AskUserQuestion');
    expect(a.pending.questions[0]).toMatchObject({ id: 'qid', header: 'Deploy?', question: 'Ship it?', options: ['Yes', 'No'] });
  });

  it('permissions approval → Permissions pending + a grant envelope', () => {
    const t = new CodexTranslator();
    const frame = { method: 'item/permissions/requestApproval', id: 9, params: { itemId: 'p-1', reason: 'net', permissions: { network: { allowed: true } }, cwd: '/w' } };
    const a = t.translate(frame as any)[0] as any;
    expect(a.pending.toolName).toBe('Permissions');
    expect(a.autoApprove).toEqual({ permissions: { network: { allowed: true } }, scope: 'turn' });
  });
});

describe('buildApprovalResponse — Claude decision → Codex response envelope', () => {
  it('command/file allow → accept, deny → decline', () => {
    expect(buildApprovalResponse('item/commandExecution/requestApproval', { behavior: 'allow' }, null)).toEqual({ decision: 'accept' });
    expect(buildApprovalResponse('item/fileChange/requestApproval', { behavior: 'deny', message: 'no' }, null)).toEqual({ decision: 'decline' });
  });

  it('requestUserInput allow → maps chosen answer TEXT back onto the Codex question id', () => {
    const pending = { requestId: 'q-1', toolName: 'AskUserQuestion', input: {}, questions: [{ id: 'qid', header: 'Deploy?', question: 'Ship it?', options: ['Yes', 'No'] }] } as any;
    const decision = { behavior: 'allow', updatedInput: { answers: { 'Ship it?': 'Yes' } } } as const;
    expect(buildApprovalResponse('item/tool/requestUserInput', decision, pending)).toEqual({ answers: { qid: { answers: ['Yes'] } } });
  });

  it('permissions allow echoes the requested profile as granted', () => {
    const pending = { requestId: 'p-1', toolName: 'Permissions', input: { permissions: { network: { allowed: true } } } } as any;
    expect(buildApprovalResponse('item/permissions/requestApproval', { behavior: 'allow' }, pending)).toEqual({ permissions: { network: { allowed: true } }, scope: 'turn' });
  });
});

describe('Codex usage accounting', () => {
  const update = (input: number, cached: number, output: number, lastInput = input) => ({
    method: 'thread/tokenUsage/updated', params: { tokenUsage: {
      total: { inputTokens: input, cachedInputTokens: cached, outputTokens: output },
      last: { inputTokens: lastInput, cachedInputTokens: cached, outputTokens: output },
    } },
  });
  const billed = (t: CodexTranslator, frame: any) => events(t.translate(frame)).filter((e) => e.subtype === 'usage_delta');

  it('deduplicates repeated totals and stamps the actual model', () => {
    const t = new CodexTranslator();
    t.init('gpt-example');
    t.translate(fx.turnStarted as any);
    expect(billed(t, update(100, 20, 10))[0].message).toMatchObject({ model: 'gpt-example', usage: { input_tokens: 80, output_tokens: 10 } });
    expect(billed(t, update(100, 20, 10))).toEqual([]);
    expect(billed(t, update(250, 50, 30))[0].message.usage).toEqual({ input_tokens: 120, cache_read_input_tokens: 30, output_tokens: 20 });
  });

  it('seeds resume history outside a turn and counts only subsequent increments', () => {
    const t = new CodexTranslator();
    expect(billed(t, update(1000, 200, 100))).toEqual([]);
    t.translate(fx.turnStarted as any);
    expect(billed(t, update(1100, 220, 110))[0].message.usage).toEqual({ input_tokens: 80, cache_read_input_tokens: 20, output_tokens: 10 });
  });

  it('never imports an unknown historical total and safely rebases reset counters', () => {
    const t = new CodexTranslator();
    t.translate(fx.turnStarted as any);
    expect(billed(t, update(1000, 0, 10, 100))[0].message.usage.input_tokens).toBe(100);
    expect(billed(t, update(20, 0, 2))).toEqual([]);
    expect(billed(t, update(30, 0, 3))[0].message.usage.input_tokens).toBe(10);
  });
});

describe('CodexTranslator — usage limits', () => {
  const limitErr = { method: 'error', params: { threadId: 'th', turnId: 'tu', willRetry: false, error: { message: "You've hit your usage limit. Try again in 2 hours 5 minutes.", codexErrorInfo: 'usageLimitExceeded', additionalDetails: null } } };
  const failedTurn = { method: 'turn/completed', params: { threadId: 'th', turn: { id: 'tu', status: 'failed' } } };

  it('a usageLimitExceeded error becomes a usage-limit action, and the failed turn that follows adds no second failure', () => {
    const t = new CodexTranslator();
    t.translate(fx.turnStarted as any);
    const out = t.translate(limitErr as any);
    expect(kinds(out)).toEqual(['event', 'usage-limit']);
    expect(out.find((a) => a.kind === 'usage-limit')).toMatchObject({ limit: { kind: 'usage' } });
    expect((out.find((a) => a.kind === 'usage-limit') as any).limit.resetsAt).toBeGreaterThan(Date.now());
    const done = t.translate(failedTurn as any);
    expect(kinds(done)).toEqual(['event']);
  });
  it('another error is still failed (and reads the v2 error.message)', () => {
    const t = new CodexTranslator();
    const out = t.translate({ method: 'error', params: { threadId: 'th', error: { message: 'boom', codexErrorInfo: 'other' }, willRetry: false } } as any);
    expect(kinds(out)).toEqual(['event', 'failed']);
    expect(events(out)[0].result).toBe('boom');
  });
  it('a model the account cannot use (codexErrorInfo modelNotFound, the shape seen live on a ChatGPT sign-in) reads in plain words', () => {
    const t = new CodexTranslator();
    const message = "The 'gpt-6.1-terra' model is not supported when using Codex with a ChatGPT account.";
    const out = t.translate({ method: 'error', params: { threadId: 'th', turnId: 'tu', willRetry: false, error: { message, codexErrorInfo: 'modelNotFound', additionalDetails: null, misalignment: null } } } as any);
    expect(kinds(out)).toEqual(['event', 'failed']);
    expect(events(out)[0]).toMatchObject({ result: 'This account cannot use GPT-6.1 Terra. Pick another model.', detail: message });
  });
  it('the flag does not leak into the next turn: a later failed turn is failed', () => {
    const t = new CodexTranslator();
    t.translate(limitErr as any); t.translate(failedTurn as any);
    t.translate(fx.turnStarted as any);
    expect(kinds(t.translate(failedTurn as any))).toEqual(['event', 'failed']);
  });
});

// Some Codex items carry their details only at item/completed (webSearch: query and action). The
// completed call is sent again as a whole tool_use with the same id, so a view and the journal show it.
describe('items whose details arrive at completion', () => {
  const started = (item: Record<string, unknown>) => ({ method: 'item/started', params: { threadId: 'th', turnId: 'tu', item } });
  const completed = (item: Record<string, unknown>) => ({ method: 'item/completed', params: { threadId: 'th', turnId: 'tu', item } });
  const toolUses = (out: TranslatedAction[]) => out.flatMap((a: any) => a.kind === 'event' && a.event.type === 'assistant' ? a.event.message.content.filter((b: any) => b.type === 'tool_use') : []);

  it('webSearch: the empty query at the start, then the query and action at completion, same id', () => {
    const t = new CodexTranslator();
    expect(toolUses(t.translate(started({ type: 'webSearch', id: 'ws1', query: '' }) as any))).toEqual([{ type: 'tool_use', id: 'ws1', name: 'WebSearch', input: { query: '' } }]);
    const out = t.translate(completed({ type: 'webSearch', id: 'ws1', query: 'codex release notes', action: { type: 'search', query: 'codex release notes' }, results: [{ title: 'x' }] }) as any);
    expect(toolUses(out)).toEqual([{ type: 'tool_use', id: 'ws1', name: 'WebSearch', input: { query: 'codex release notes', action: { type: 'search', query: 'codex release notes' } } }]);
    expect((out[out.length - 1] as any).event.message.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'ws1' });
  });

  it('a command whose input did not change is not sent again; only its result', () => {
    const t = new CodexTranslator();
    t.translate(started({ type: 'commandExecution', id: 'c1', command: 'ls', cwd: '/w', status: 'inProgress' }) as any);
    const out = t.translate(completed({ type: 'commandExecution', id: 'c1', command: 'ls', cwd: '/w', status: 'completed', aggregatedOutput: 'a.txt', exitCode: 0, durationMs: 4 }) as any);
    expect(toolUses(out)).toEqual([]);
    expect(out).toHaveLength(1);
  });

  it('a file change whose list grew after the start is sent again with the final list', () => {
    const t = new CodexTranslator();
    t.translate(started({ type: 'fileChange', id: 'f1', changes: [{ path: 'a.ts', kind: { type: 'update' }, diff: '+a' }], status: 'inProgress' }) as any);
    const out = t.translate(completed({ type: 'fileChange', id: 'f1', changes: [{ path: 'a.ts', kind: { type: 'update' }, diff: '+a' }, { path: 'b.ts', kind: { type: 'add' }, diff: '+b' }], status: 'completed' }) as any);
    expect(toolUses(out).map((b: any) => b.input.changes.map((c: any) => c.path))).toEqual([['a.ts', 'b.ts']]);
  });

  it('an image generation shows its prompt once it is known; its saved path stays out of the input', () => {
    const t = new CodexTranslator();
    t.translate(started({ type: 'imageGeneration', id: 'g1', status: 'inProgress' }) as any);
    const out = t.translate(completed({ type: 'imageGeneration', id: 'g1', status: 'completed', revisedPrompt: 'a red chair', savedPath: '/w/img.png' }) as any);
    expect(toolUses(out)).toEqual([{ type: 'tool_use', id: 'g1', name: 'ImageGeneration', input: { prompt: 'a red chair' } }]);
  });
});
