// packages/core/src/structured/grok-manager.test.ts
//
// Drives GrokStructuredSessionManager against a FAKE `grok agent stdio` (a node script
// speaking just enough ACP), so the JSON-RPC plumbing — handshake, session/new vs
// session/load, prompt turns, permission answers, cancel — is tested without the real
// binary, network, or credentials.

import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { GrokStructuredSessionManager } from './grok-manager.js';

const FAKE = `
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const notify = (method, params) => write({ jsonrpc: '2.0', method, params });
const MODE = process.env.FAKE_MODE || 'new';
let sessionId = null;
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') return write({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (msg.method === 'session/new') {
    if (MODE === 'auth') return write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
    sessionId = 'sess-fake-1';
    return write({ jsonrpc: '2.0', id: msg.id, result: { sessionId, models: { currentModelId: 'grok-4.6' } } });
  }
  if (msg.method === 'session/load') {
    sessionId = msg.params.sessionId;
    // Replay: a user turn, a whole agent message, and a turn boundary — all before the response.
    notify('session/update', { sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'earlier question' } }, _meta: { isReplay: true } });
    notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'earlier answer' } }, _meta: { isReplay: true } });
    notify('_x.ai/session/update', { sessionId, update: { sessionUpdate: 'turn_completed', stop_reason: 'end_turn', usage: { inputTokens: 5, outputTokens: 5 } }, _meta: { isReplay: true } });
    return write({ jsonrpc: '2.0', id: msg.id, result: { models: { currentModelId: 'grok-4.6' } } });
  }
  if (msg.method === 'session/prompt') {
    const finish = (stopReason) => write({ jsonrpc: '2.0', id: msg.id, result: { stopReason } });
    if (MODE === 'permission') {
      // Ask permission mid-turn; the answer decides how the turn ends.
      write({ jsonrpc: '2.0', id: 999, method: 'session/request_permission', params: {
        sessionId,
        toolCall: { toolCallId: 'call-1', title: 'run_terminal_command', kind: 'execute', rawInput: { command: 'echo hi' } },
        options: [
          { optionId: 'ok', name: 'Allow', kind: 'allow_once' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ],
      } });
      global.pendingFinish = finish;
      return;
    }
    if (MODE === 'rate-limit') {
      // The real order of a Grok free-usage stop: retries run out, the turn ends "rate_limit", the call returns.
      notify('_x.ai/session/update', { sessionId, update: { sessionUpdate: 'retry_state', type: 'exhausted', attempts: 0, is_rate_limited: true, reason: "API error (status 429 Too Many Requests): subscription:free-usage-exhausted: You've used all the included free usage for model grok-4.7 for now. Usage resets over a rolling 24-hour window." } });
      notify('_x.ai/session_notification', { sessionId, update: { sessionUpdate: 'turn_completed', stop_reason: 'rate_limit' } });
      return finish('end_turn');
    }
    if (MODE === 'rate-limit-then-rpc-error') {
      // The turn ended "rate_limit" and THEN the prompt call was rejected: one stop, not two.
      notify('_x.ai/session/update', { sessionId, update: { sessionUpdate: 'retry_state', type: 'exhausted', attempts: 0, is_rate_limited: true, reason: 'API error (status 429 Too Many Requests): subscription:free-usage-exhausted' } });
      notify('_x.ai/session_notification', { sessionId, update: { sessionUpdate: 'turn_completed', stop_reason: 'rate_limit' } });
      return write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Rate limited' } });
    }
    if (MODE === 'rate-limit-rpc') {
      // The retries ran out and the call itself failed.
      notify('_x.ai/session/update', { sessionId, update: { sessionUpdate: 'retry_state', type: 'exhausted', attempts: 0, is_rate_limited: true, reason: 'API error (status 429 Too Many Requests): subscription:free-usage-exhausted: You\\'ve used all the included free usage.' } });
      return write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Rate limited' } });
    }
    if (MODE === 'echo-prompt') {
      // Echo the RECEIVED prompt array back as prose, so a test can assert exactly what
      // wire shape toPrompt produced (e.g. an ACP image block, not a text marker).
      notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(msg.params.prompt) } } });
      notify('_x.ai/session_notification', { sessionId, update: { sessionUpdate: 'turn_completed', stop_reason: 'end_turn', usage: {} } });
      return finish('end_turn');
    }
    if (MODE === 'fail-then-ok') {
      // Turn 1: prose, a tool call (closes the prose block), then the prompt RPC fails.
      // Turn 2: a normal turn with its own prose.
      global.prompts = (global.prompts || 0) + 1;
      if (global.prompts === 1) {
        notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STALE-BLOCK' } } });
        notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'read', kind: 'read', status: 'pending' } });
        return write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'boom' } });
      }
      notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } });
      notify('_x.ai/session_notification', { sessionId, update: { sessionUpdate: 'turn_completed', stop_reason: 'end_turn', usage: {} } });
      return finish('end_turn');
    }
    if (MODE === 'silent') {
      // A turn that ends with NO turn_completed notification — the prompt response is the
      // only boundary signal. (Also what a cancel looks like.)
      notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } } });
      return setTimeout(() => finish('cancelled'), 30);
    }
    notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello from fake' } } });
    notify('_x.ai/session_notification', { sessionId, update: { sessionUpdate: 'turn_completed', stop_reason: 'end_turn', usage: { inputTokens: 10, outputTokens: 3, apiDurationMs: 5 } } });
    return finish('end_turn');
  }
  if (msg.id !== undefined && msg.result?.outcome) {
    // The permission answer — echo which option was picked, end the turn, and resolve it.
    notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'picked:' + (msg.result.outcome.optionId || msg.result.outcome.outcome) } } });
    notify('_x.ai/session_notification', { sessionId, update: { sessionUpdate: 'turn_completed', stop_reason: 'end_turn', usage: {} } });
    if (global.pendingFinish) { global.pendingFinish('end_turn'); global.pendingFinish = null; }
    return;
  }
});
`;

let fakePath: string;
const managers: GrokStructuredSessionManager[] = [];

beforeAll(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-mgr-test-'));
  fakePath = path.join(dir, 'fake-grok-acp.cjs');
  fs.writeFileSync(fakePath, FAKE);
});

afterEach(() => {
  for (const m of managers.splice(0)) m.killAll();
});

function makeManager(): GrokStructuredSessionManager {
  const m = new GrokStructuredSessionManager();
  managers.push(m);
  return m;
}

function spawnOpts(extra: Record<string, unknown> = {}) {
  return {
    command: process.execPath,
    args: [fakePath],
    workDir: os.tmpdir(),
    ...extra,
  } as any;
}

const until = <T>(fn: (resolve: (v: T) => void) => void, ms = 3000): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), ms);
    fn((v) => { clearTimeout(timer); resolve(v); });
  });

describe('GrokStructuredSessionManager', () => {
  it('spawn → handshake, session/new, a session emit, and an init event with the model', async () => {
    const m = makeManager();
    const sessionId = until<string>((resolve) => m.on('session', (_tid, sid) => resolve(sid)));
    m.spawn('t1', spawnOpts());
    expect(await sessionId).toBe('sess-fake-1');
    // The init event lands in the ring once the session is bound.
    await until<void>((resolve) => {
      const tick = () => (m.getEvents('t1').some((e: any) => e?.type === 'system' && e?.subtype === 'init') ? resolve() : setTimeout(tick, 10));
      tick();
    });
    const init: any = m.getEvents('t1').find((e: any) => e?.type === 'system' && e?.subtype === 'init');
    expect(init.model).toBe('grok-4.6');
  });

  it('the sign-in frame names the account of the thread', async () => {
    const m = makeManager();
    const frame = until<any>((resolve) => m.on('auth-required', (_tid, f) => resolve(f)));
    m.spawn('t1', spawnOpts({ accountId: 'g2', env: { FAKE_MODE: 'auth' } }));
    expect(await frame).toMatchObject({ type: 'system', subtype: 'auth_required', provider: 'grok', accountId: 'g2' });
    expect(m.getEvents('t1').find((e: any) => e?.subtype === 'auth_required')).toMatchObject({ accountId: 'g2' });
  });

  it('a failed prompt does not leak its texts into the next turn (owner-decisions capture)', async () => {
    const m = makeManager();
    m.spawn('t1', spawnOpts({ env: { FAKE_MODE: 'fail-then-ok' } }));
    const failed = until<void>((resolve) => m.on('failed', () => resolve()));
    m.sendMessage('t1', 'first', 'user');
    await failed;
    const idle = until<void>((resolve) => m.on('idle', () => resolve()));
    m.sendMessage('t1', 'second', 'user');
    await idle;
    expect(m.getTurnTexts('t1')).toEqual(['Done.']);
  });

  it('a free-usage stop emits usage-limit once, and neither idle nor failed', async () => {
    const m = makeManager();
    m.spawn('t1', spawnOpts({ env: { FAKE_MODE: 'rate-limit' } }));
    const seen: string[] = [];
    for (const e of ['idle', 'failed', 'needs-help']) m.on(e, () => seen.push(e));
    const limits: any[] = [];
    m.on('usage-limit', (tid, limit) => limits.push({ tid, limit }));
    m.sendMessage('t1', 'hi', 'user');
    await until<void>((resolve) => { const tick = () => (limits.length ? resolve() : setTimeout(tick, 10)); tick(); });
    await new Promise((r) => setTimeout(r, 100));
    expect(limits).toHaveLength(1);
    expect(limits[0].tid).toBe('t1');
    expect(limits[0].limit).toMatchObject({ kind: 'usage', resetsAt: null });
    expect(seen).toEqual([]);
  });

  it("a usage-limit stop sends 'scheduled' with the pause label first, so the turn closes (both paths)", async () => {
    for (const mode of ['rate-limit', 'rate-limit-rpc']) {
      const m = makeManager();
      m.spawn(`t-${mode}`, spawnOpts({ env: { FAKE_MODE: mode } }));
      const order: string[] = [];
      let label = '';
      m.on('scheduled', (_tid, l) => { order.push('scheduled'); label = l; });
      m.on('usage-limit', () => order.push('usage-limit'));
      m.sendMessage(`t-${mode}`, 'hi', 'user');
      await until<void>((resolve) => { const tick = () => (order.includes('usage-limit') ? resolve() : setTimeout(tick, 10)); tick(); });
      expect(order, mode).toEqual(['scheduled', 'usage-limit']);
      expect(label, mode).toMatch(/^Paused: usage limit, reset time unknown/);
    }
  });

  it('a rate_limit turn end followed by a rejected prompt call is one pause, not a pause and a failure', async () => {
    const m = makeManager();
    m.spawn('t1', spawnOpts({ env: { FAKE_MODE: 'rate-limit-then-rpc-error' } }));
    const seen: string[] = [];
    for (const e of ['idle', 'failed', 'needs-help']) m.on(e, () => seen.push(e));
    const limits: any[] = [];
    m.on('usage-limit', (_tid, l) => limits.push(l));
    m.sendMessage('t1', 'hi', 'user');
    await until<void>((resolve) => { const tick = () => (limits.length ? resolve() : setTimeout(tick, 10)); tick(); });
    await new Promise((r) => setTimeout(r, 150));
    expect(limits).toHaveLength(1);
    expect(seen).toEqual([]);
    expect((m.getEvents('t1') as any[]).filter((e) => e?.type === 'result' && e?.is_error === true)).toHaveLength(1);
  });

  it('a failed prompt call after the retries ran out is a usage-limit pause, not a failure', async () => {
    const m = makeManager();
    m.spawn('t1', spawnOpts({ env: { FAKE_MODE: 'rate-limit-rpc' } }));
    const seen: string[] = [];
    m.on('failed', () => seen.push('failed'));
    const limit = until<any>((resolve) => m.on('usage-limit', (_tid, l) => resolve(l)));
    m.sendMessage('t1', 'hi', 'user');
    expect((await limit).kind).toBe('usage');
    await new Promise((r) => setTimeout(r, 100));
    expect(seen).toEqual([]);
  });

  it('sendMessage → user echo + busy, streamed events, then idle with the turn summary', async () => {
    const m = makeManager();
    m.spawn('t1', spawnOpts());
    const gotBusy = until<void>((resolve) => m.on('busy', () => resolve()));
    const idle = until<any>((resolve) => m.on('idle', (_tid, detail) => resolve(detail)));
    m.sendMessage('t1', 'hi there', 'user');
    await gotBusy;
    const detail = await idle;
    expect(detail.summary).toBe('hello from fake');
    const events = m.getEvents('t1') as any[];
    const echo = events.find((e) => e?.type === 'user' && e?.meta?.source === 'user');
    expect(echo.message.content[0].text).toBe('hi there');
    expect(events.some((e) => e?.type === 'result' && e?.subtype === 'grok_turn')).toBe(true);
  });

  it('a declared needs_you wins over the translator boundary at the turn end', async () => {
    const m = makeManager();
    m.spawn('t1', spawnOpts());
    const needsHelp = until<any>((resolve) => m.on('needs-help', (_tid, detail) => resolve(detail)));
    m.sendMessage('t1', 'hi');
    m.noteDeclaredStatus('t1', { state: 'needs_you', summary: 'pick a color', ask: 'Red or blue?' });
    const detail = await needsHelp;
    expect(detail).toMatchObject({ ask: 'Red or blue?', inferred: false });
  });

  it('resume (resumeId) → session/load; replay lands in the ring with NO idle/busy emitted', async () => {
    const m = makeManager();
    let boundaries = 0;
    m.on('idle', () => boundaries++);
    m.on('busy', () => boundaries++);
    const sessionEmit = until<string>((resolve) => m.on('session', (_tid, sid) => resolve(sid)));
    m.spawn('t1', spawnOpts({ resumeId: 'sess-resumed-9' }));
    expect(await sessionEmit).toBe('sess-resumed-9');
    await until<void>((resolve) => {
      const tick = () => (m.getEvents('t1').some((e: any) => e?.type === 'assistant') ? resolve() : setTimeout(tick, 10));
      tick();
    });
    const events = m.getEvents('t1') as any[];
    const user = events.find((e) => e?.type === 'user');
    expect(user.message.content[0].text).toBe('earlier question');
    const agent = events.find((e) => e?.type === 'assistant');
    expect(agent.message.content[0].text).toBe('earlier answer');
    // Replay writes no per-turn footers (no usage double-counting, no rendered cards)…
    expect(events.some((e) => e?.type === 'result' && e?.subtype !== 'backfill')).toBe(false);
    expect(boundaries).toBe(0);
    // …but it MUST end with the synthetic settle the client swallows: replayed whole
    // `assistant` events set the chat's busy=true, and with no result after them a revived
    // thread showed "Working…" forever (the same fix cc-sessions.ts applies for Claude).
    const last = events[events.length - 1];
    expect(last).toMatchObject({ type: 'result', subtype: 'backfill', is_error: false });
  });

  it('a turn with no turn_completed still settles when the prompt response lands', async () => {
    const m = makeManager();
    m.spawn('t1', spawnOpts({ env: { FAKE_MODE: 'silent' } }));
    const idle = until<any>((resolve) => m.on('idle', (_tid, detail) => resolve(detail)));
    m.sendMessage('t1', 'hi');
    const detail = await idle;
    expect(detail).toBeDefined(); // settled via the response fallback, not a notification
  });

  it('autonomous thread auto-answers a permission request with the allow option', async () => {
    const m = makeManager();
    m.spawn('t1', spawnOpts({ env: { FAKE_MODE: 'permission' }, escalate: false }));
    const idle = until<any>((resolve) => m.on('idle', () => resolve(m.getEvents('t1'))));
    m.sendMessage('t1', 'do it');
    const events = (await idle) as any[];
    // The fake echoes which option the answer picked.
    const picked = events.filter((e) => e?.type === 'stream_event').map((e) => e.event?.delta?.text ?? '').join('');
    expect(picked).toContain('picked:ok');
  });

  it('supervised thread surfaces the permission, and answerPermission(deny) picks reject', async () => {
    const m = makeManager();
    m.spawn('t1', spawnOpts({ env: { FAKE_MODE: 'permission' }, escalate: true }));
    const pending = until<any>((resolve) => m.on('permission', (_tid, p) => resolve(p)));
    m.sendMessage('t1', 'do it');
    const p = await pending;
    expect(p.toolName).toBe('run_terminal_command');
    expect(m.getPending('t1')?.requestId).toBe(p.requestId);
    const idle = until<any>((resolve) => m.on('idle', () => resolve(m.getEvents('t1'))));
    expect(m.answerPermission('t1', p.requestId, { behavior: 'deny', message: 'no' })).toBe(true);
    const events = (await idle) as any[];
    const picked = events.filter((e) => e?.type === 'stream_event').map((e) => e.event?.delta?.text ?? '').join('');
    expect(picked).toContain('picked:no');
    expect(m.getPending('t1')).toBeNull();
  });

  it('an image block reaches the wire as a REAL ACP image, not a text marker', async () => {
    // grok agent stdio declares promptCapabilities.image=false, but a live probe proved the
    // channel accepts {type:'image', data, mimeType} and the model SEES the picture — the
    // declaration is stale. Send the image through; never degrade it to a marker.
    const m = makeManager();
    m.spawn('t1', spawnOpts({ env: { FAKE_MODE: 'echo-prompt' } }));
    const idle = until<any>((resolve) => m.on('idle', () => resolve(m.getEvents('t1'))));
    m.sendMessage('t1', [
      { type: 'text', text: 'what color?' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
    ]);
    const events = (await idle) as any[];
    const echoed = events.filter((e) => e?.type === 'stream_event').map((e) => e.event?.delta?.text ?? '').join('');
    const prompt = JSON.parse(echoed);
    expect(prompt).toEqual([
      { type: 'text', text: 'what color?' },
      { type: 'image', data: 'QUJD', mimeType: 'image/png' },
    ]);
  });

  it('kill tears the session down and isAlive flips', async () => {
    const m = makeManager();
    m.spawn('t1', spawnOpts());
    expect(m.isAlive('t1')).toBe(true);
    m.kill('t1');
    expect(m.isAlive('t1')).toBe(false);
  });
});

describe('queued ACP turn boundaries', () => {
  it('starts each queued turn after its predecessor settles', async () => {
    const m = makeManager();
    const order: string[] = [];
    m.on('busy', () => order.push('busy'));
    m.on('idle', () => order.push('idle'));
    m.spawn('queued', spawnOpts());
    const done = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('queued turns did not settle')), 5000);
      let count = 0;
      m.on('idle', () => { if (++count === 2) { clearTimeout(timeout); resolve(); } });
    });
    m.sendMessage('queued', 'first');
    m.sendMessage('queued', 'second');
    await done;
    expect(order).toEqual(['busy', 'idle', 'busy', 'idle']);
  });
  // W1-D (stall watchdog): the time of the last frame that entered the ring.
  it('lastFrameAt moves when a frame arrives', async () => {
    const m = makeManager();
    expect(m.lastFrameAt('t1')).toBeUndefined(); // no session
    const before = Date.now();
    m.spawn('t1', spawnOpts());
    await until<void>((resolve) => {
      const tick = () => (m.getEvents('t1').some((e: any) => e?.type === 'system' && e?.subtype === 'init') ? resolve() : setTimeout(tick, 10));
      tick();
    });
    const first = m.lastFrameAt('t1')!;
    expect(first).toBeGreaterThanOrEqual(before);
    await new Promise((r) => setTimeout(r, 15));
    expect(m.lastFrameAt('t1')).toBe(first); // no frame, no move
    const idle = until<void>((resolve) => m.on('idle', () => resolve()));
    m.sendMessage('t1', 'hello', 'user');
    await idle;
    expect(m.lastFrameAt('t1')!).toBeGreaterThan(first);
    m.kill('t1');
    expect(m.lastFrameAt('t1')).toBeUndefined();
  });
});
