import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { handleRequest, callTool, TOOLS } from '../../src/overseer/agency-mcp.js';
import { modelFor } from '../../src/overseer/prompts.js';

describe('agency-mcp', () => {
  const origFetch = global.fetch;
  const origApi = process.env.DISPATCH_API;
  const origSession = process.env.DISPATCH_SESSION;
  const origTerminal = process.env.DISPATCH_TERMINAL;
  const origSpawnDepth = process.env.DISPATCH_SPAWN_DEPTH;

  beforeEach(() => {
    process.env.DISPATCH_API = 'http://localhost:9999';
    process.env.DISPATCH_SESSION = 'sess-1';
    delete process.env.DISPATCH_TERMINAL;
    delete process.env.DISPATCH_SPAWN_DEPTH;
  });
  afterEach(() => {
    global.fetch = origFetch;
    if (origApi === undefined) delete process.env.DISPATCH_API; else process.env.DISPATCH_API = origApi;
    if (origSession === undefined) delete process.env.DISPATCH_SESSION; else process.env.DISPATCH_SESSION = origSession;
    if (origTerminal === undefined) delete process.env.DISPATCH_TERMINAL; else process.env.DISPATCH_TERMINAL = origTerminal;
    if (origSpawnDepth === undefined) delete process.env.DISPATCH_SPAWN_DEPTH; else process.env.DISPATCH_SPAWN_DEPTH = origSpawnDepth;
    vi.restoreAllMocks();
  });

  // spawn_agent/queue_agent now resolve harness/model server-side via GET .../overseer/worker-defaults
  // BEFORE the create call. This is the default (claude-code, available) response for that call.
  const workerDefaultsOk = () => ({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ harness: 'claude-code', available: true }) });

  it('tools/list returns the agency tools', async () => {
    const res = await handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res).not.toBeNull();
    const names = (res!.result as any).tools.map((t: any) => t.name).sort();
    expect(names).toEqual([
      'answer_agent', 'complete_agent', 'ledger_add', 'ledger_add_from_agent', 'ledger_decide_self', 'ledger_import',
      'ledger_list', 'ledger_mark_default', 'ledger_note', 'ledger_resolve', 'ledger_set_title', 'ledger_show', 'list_agents', 'list_missions',
      'list_projects', 'list_threads', 'list_watches', 'message_agent', 'message_thread', 'notify', 'plugin_list', 'post_image', 'queue_agent', 'read_agent',
      'read_thread', 'report_status', 'skill_list', 'spawn_agent', 'start_agent', 'unwatch_thread', 'watch_thread',
    ]);
    expect(TOOLS).toHaveLength(36); // the five read-only memory tools (MEMORY_TOOLS) are listed only with DISPATCH_MEMORY=1
  });

  it('initialize returns protocolVersion + tools capability', async () => {
    const res = await handleRequest({ jsonrpc: '2.0', id: 0, method: 'initialize' });
    const r = res!.result as any;
    expect(typeof r.protocolVersion).toBe('string');
    expect(r.capabilities).toHaveProperty('tools');
  });

  it('notifications (no id) get no response', async () => {
    expect(await handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
  });

  it('spawn_agent issues create + seed-message fetches and returns the agentId', async () => {
    const fetchMock = vi.fn()
      // 1) worker-defaults resolution
      .mockResolvedValueOnce(workerDefaultsOk())
      // 2) create terminal -> returns the new terminal JSON
      .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'agent-1', label: 'researcher agent' }) })
      // 3) seed message -> 204 no body
      .mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
    global.fetch = fetchMock as any;

    const out = await callTool('spawn_agent', { agentType: 'researcher', task: 'investigate X' });
    expect(out.isError).toBeUndefined();
    expect(JSON.parse((out.content[0] as any).text)).toEqual({ agentId: 'agent-1', label: 'researcher agent' });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    // worker-defaults
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:9999/api/sessions/sess-1/overseer/worker-defaults?agentType=researcher');
    // create
    const [createUrl, createInit] = fetchMock.mock.calls[1];
    expect(createUrl).toBe('http://localhost:9999/api/sessions/sess-1/terminals');
    expect(createInit.method).toBe('POST');
    expect(JSON.parse(createInit.body)).toEqual({
      type: 'claude-code',
      label: 'researcher agent',
      config: { transport: 'structured', agentType: 'researcher', role: 'agent', spawnDepth: 1 },
    });
    // seed message
    const [msgUrl, msgInit] = fetchMock.mock.calls[2];
    expect(msgUrl).toBe('http://localhost:9999/api/terminals/agent-1/message');
    expect(msgInit.method).toBe('POST');
    expect(JSON.parse(msgInit.body)).toEqual({ text: 'investigate X', source: 'coordinator' });
  });

  it('spawn_agent records the calling thread as spawnedBy', async () => {
    process.env.DISPATCH_TERMINAL = 'parent-1';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(workerDefaultsOk())
      .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'agent-1' }) })
      .mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
    global.fetch = fetchMock as any;
    await callTool('spawn_agent', { agentType: 'researcher', task: 'look' });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).config.spawnedBy).toBe('parent-1');
  });

  it('queue_agent records the calling thread as spawnedBy', async () => {
    process.env.DISPATCH_TERMINAL = 'parent-1';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(workerDefaultsOk())
      .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'agent-2' }) });
    global.fetch = fetchMock as any;
    await callTool('queue_agent', { agentType: 'researcher', task: 'later' });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).config.spawnedBy).toBe('parent-1');
  });

  it('read_agent returns the agent assistant output + tools + status (the read channel)', async () => {
    const fetchMock = vi.fn()
      // 0) project check
      .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ id: 'agent-1', sessionId: 'sess-1' }) })
      // 1) GET /conversation -> items
      .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ items: [
        { kind: 'user', text: 'investigate the repo' },
        { kind: 'assistant', text: 'Found A' },
        { kind: 'tool', toolName: 'Grep' },
        { kind: 'assistant', text: 'Recommend B' },
      ] }) })
      // 2) GET /terminals/:id -> status
      .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ id: 'agent-1', status: 'waiting' }) });
    global.fetch = fetchMock as any;

    const out = await callTool('read_agent', { agentId: 'agent-1' });
    expect(out.isError).toBeUndefined();
    const body = JSON.parse((out.content[0] as any).text);
    expect(body).toEqual({ agentId: 'agent-1', status: 'waiting', output: expect.any(String), tools: ['Grep'] });
    // The agent's words come back inside a marked data block.
    expect(body.output).toMatch(/^\[\[\[UNTRUSTED ([0-9a-f]{16}) from agent agent-1[^\n]*\n+Found A\n\nRecommend B\n\[\[\[END UNTRUSTED \1\]\]\]$/);
    expect(fetchMock.mock.calls[1][0]).toBe('http://localhost:9999/api/terminals/agent-1/conversation?limit=500');
  });

  it('spawn_agent forwards a mission into the create body config', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(workerDefaultsOk())
      .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'a3', label: 'implementer agent' }) })
      .mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
    global.fetch = fetchMock as any;
    const out = await callTool('spawn_agent', { agentType: 'implementer', task: 'do it', mission: 'Auth refactor' });
    expect(out.isError).toBeUndefined();
    expect(JSON.parse((out.content[0] as any).text)).toEqual({ agentId: 'a3', label: 'implementer agent', mission: 'Auth refactor' });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      type: 'claude-code',
      label: 'implementer agent',
      config: { transport: 'structured', agentType: 'implementer', role: 'agent', mission: 'Auth refactor', spawnDepth: 1 },
    });
  });

  it('spawn_agent omits mission from config when not provided', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(workerDefaultsOk())
      .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'a4', label: 'researcher agent' }) })
      .mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
    global.fetch = fetchMock as any;
    await callTool('spawn_agent', { agentType: 'researcher', task: 'look' });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).config).toEqual({
      transport: 'structured', agentType: 'researcher', role: 'agent', spawnDepth: 1,
    });
  });

  it('spawn_agent forwards an explicit model override into the create body config', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(workerDefaultsOk())
      .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'a5', label: 'researcher agent' }) })
      .mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
    global.fetch = fetchMock as any;
    await callTool('spawn_agent', { agentType: 'researcher', task: 'quick lookup', model: 'sonnet' });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).config).toEqual({
      transport: 'structured', agentType: 'researcher', role: 'agent', model: 'sonnet', spawnDepth: 1,
    });
  });

  it('spawn_agent omits model from config when not provided (tier default applies later at spawn time)', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(workerDefaultsOk())
      .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'a6', label: 'researcher agent' }) })
      .mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
    global.fetch = fetchMock as any;
    await callTool('spawn_agent', { agentType: 'researcher', task: 'look' });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).config).toEqual({
      transport: 'structured', agentType: 'researcher', role: 'agent', spawnDepth: 1,
    });
  });

  it('end-to-end: spawn_agent config resolves via modelFor to the explicit override, or the implementer tier default when omitted', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(workerDefaultsOk())
      .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'a7', label: 'implementer agent' }) })
      .mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
    global.fetch = fetchMock as any;
    await callTool('spawn_agent', { agentType: 'implementer', task: 'small edit', model: 'sonnet' });
    const overriddenConfig = JSON.parse(fetchMock.mock.calls[1][1].body).config;
    expect(modelFor(overriddenConfig)).toBe('sonnet'); // override wins over the implementer's opus default

    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(workerDefaultsOk())
      .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'a8', label: 'implementer agent' }) })
      .mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
    await callTool('spawn_agent', { agentType: 'implementer', task: 'do it' });
    const defaultConfig = JSON.parse(fetchMock.mock.calls[1][1].body).config;
    expect(modelFor(defaultConfig)).toBe('opus'); // falls back to the implementer tier default (opus since 2026-11-27)
  });

  it('end-to-end: queue_agent config resolves via modelFor to the explicit override, or the researcher tier default when omitted', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(workerDefaultsOk())
      .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'q7', label: 'researcher agent' }) });
    global.fetch = fetchMock as any;
    await callTool('queue_agent', { agentType: 'researcher', task: 'quick lookup', model: 'sonnet' });
    const overriddenConfig = JSON.parse(fetchMock.mock.calls[1][1].body).config;
    expect(modelFor(overriddenConfig)).toBe('sonnet'); // override wins over the researcher's opus default

    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(workerDefaultsOk())
      .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'q8', label: 'researcher agent' }) });
    await callTool('queue_agent', { agentType: 'researcher', task: 'investigate' });
    const defaultConfig = JSON.parse(fetchMock.mock.calls[1][1].body).config;
    expect(modelFor(defaultConfig)).toBe('opus'); // falls back to the researcher tier default (no regression)
  });

  it('list_missions aggregates distinct missions with live/total counts', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify([
        { id: 'c1', label: 'Overseer', status: 'working', config: { role: 'coordinator' } },
        { id: 'a1', label: 'researcher', status: 'working', config: { role: 'agent', agentType: 'researcher', mission: 'Auth refactor' } },
        { id: 'a2', label: 'implementer', status: 'done', config: { role: 'agent', agentType: 'implementer', mission: 'Auth refactor' } },
        { id: 'a3', label: 'planner', status: 'needs_input', config: { agentType: 'planner', mission: 'Checkout bug' } },
        { id: 'a4', label: 'reviewer', status: 'waiting', config: { agentType: 'reviewer' } },
        { id: 's1', label: 'Terminal', status: 'waiting', config: {} },
      ]),
    });
    global.fetch = fetchMock as any;
    const out = await callTool('list_missions', {});
    expect(out.isError).toBeUndefined();
    expect(JSON.parse((out.content[0] as any).text)).toEqual([
      { mission: 'Auth refactor', live: 1, total: 2 },
      { mission: 'Checkout bug', live: 1, total: 1 },
      { mission: 'General', live: 1, total: 1 },
    ]);
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:9999/api/sessions/sess-1/terminals');
  });

  it('spawn_agent honors a custom name as the label', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(workerDefaultsOk())
      .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'a2', label: 'Recon' }) })
      .mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
    global.fetch = fetchMock as any;
    await callTool('spawn_agent', { agentType: 'planner', name: 'Recon', task: 'plan it' });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).label).toBe('Recon');
  });

  describe('spawn_agent / queue_agent — explicit harness runs through the availability guard', () => {
    it('an explicit harness arg is forwarded to worker-defaults as ?harness=, and its resolved model is used', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ harness: 'codex', model: 'gpt-5-codex', available: true }) })
        .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'h1', label: 'researcher agent' }) })
        .mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
      global.fetch = fetchMock as any;

      const out = await callTool('spawn_agent', { agentType: 'researcher', task: 'x', harness: 'codex' });

      expect(out.isError).toBeUndefined();
      expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:9999/api/sessions/sess-1/overseer/worker-defaults?agentType=researcher&harness=codex');
      const createBody = JSON.parse(fetchMock.mock.calls[1][1].body);
      expect(createBody.type).toBe('codex');
      expect(createBody.config.model).toBe('gpt-5-codex');
    });

    it('spawn_agent throws (MCP isError) when the server reports the harness unavailable, even for an explicit harness', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ harness: 'grok', available: false, reason: 'grok CLI is not installed on this server' }) });
      global.fetch = fetchMock as any;

      const out = await callTool('spawn_agent', { agentType: 'researcher', task: 'x', harness: 'grok' });

      expect(out.isError).toBe(true);
      expect((out.content[0] as any).text).toContain('grok CLI is not installed');
      // Never reached the create call — the guard fires before any thread is created.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('spawn_agent refuses a GPT model that resolved onto claude-code (no harness passed), before any thread exists', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce(workerDefaultsOk());
      global.fetch = fetchMock as any;

      const out = await callTool('spawn_agent', { agentType: 'researcher', task: 'x', model: 'gpt-6-astra' });

      expect(out.isError).toBe(true);
      expect((out.content[0] as any).text).toContain("pass harness 'codex' with it");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('spawn_agent and queue_agent schemas say the model never picks the harness', async () => {
      for (const name of ['spawn_agent', 'queue_agent']) {
        const tool = TOOLS.find((t: any) => t.name === name) as any;
        expect(tool.inputSchema.properties.harness.description).toContain('The model never picks the harness');
      }
    });

    it('queue_agent throws when the server reports the resolved (non-explicit) harness unavailable', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ harness: 'claude-code', available: false, reason: 'claude-code CLI is not installed on this server' }) });
      global.fetch = fetchMock as any;

      const out = await callTool('queue_agent', { agentType: 'researcher', task: 'x' });

      expect(out.isError).toBe(true);
      expect((out.content[0] as any).text).toContain('not installed');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it('list_agents filters to agent-role / typed threads', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify([
        { id: 'c1', label: 'Overseer', status: 'idle', config: { role: 'coordinator' } },
        { id: 'a1', label: 'researcher agent', status: 'working', config: { role: 'agent', agentType: 'researcher' } },
        { id: 'a2', label: 'planner agent', status: 'idle', config: { agentType: 'planner' } },
        { id: 's1', label: 'Terminal', status: 'idle', config: {} },
      ]),
    });
    global.fetch = fetchMock as any;
    const out = await callTool('list_agents', {});
    expect(out.isError).toBeUndefined();
    expect(JSON.parse((out.content[0] as any).text)).toEqual([
      { id: 'a1', label: 'researcher agent', agentType: 'researcher', status: 'working' },
      { id: 'a2', label: 'planner agent', agentType: 'planner', status: 'idle' },
    ]);
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:9999/api/sessions/sess-1/terminals');
  });

  it('list_agents shows the requestId of an agent\'s pending question', async () => {
    const ok = (body: unknown) => ({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(body) });
    global.fetch = vi.fn(async (url: string) => {
      if (String(url).endsWith('/sessions/sess-1/terminals')) {
        return ok([
          { id: 'a1', label: 'one', status: 'working', config: { agentType: 'researcher' } },
          { id: 'a2', label: 'two', status: 'idle', config: { agentType: 'planner' } },
        ]);
      }
      if (String(url).endsWith('/terminals/a1/permission')) return ok({ requestId: 'req-9', toolName: 'AskUserQuestion', questions: [{ header: 'Choice', question: 'Which?' }] });
      return ok(null);
    }) as any;
    const out = await callTool('list_agents', {});
    expect(JSON.parse((out.content[0] as any).text)).toEqual([
      { id: 'a1', label: 'one', agentType: 'researcher', status: 'working', pendingQuestionRequestId: 'req-9' },
      { id: 'a2', label: 'two', agentType: 'planner', status: 'idle' },
    ]);
  });

  it('read_agent returns the pending question with its requestId, so answer_agent still works after the coordinator forgets the PAUSED notice', async () => {
    const ok = (body: unknown) => ({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(body) });
    global.fetch = vi.fn(async (url: string) => {
      if (String(url).includes('/conversation')) return ok({ items: [{ kind: 'assistant', text: 'Asking' }] });
      if (String(url).endsWith('/terminals/a1/permission')) {
        return ok({ requestId: 'req-9', toolName: 'AskUserQuestion', questions: [{ header: 'Choice', question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] });
      }
      return ok({ id: 'a1', sessionId: 'sess-1', status: 'working' });
    }) as any;
    const out = await callTool('read_agent', { agentId: 'a1' });
    expect(JSON.parse((out.content[0] as any).text).pendingQuestion).toEqual({
      requestId: 'req-9',
      questions: [{ header: 'Choice', question: 'Which?', options: ['A', 'B'] }],
    });
  });

  it('read_agent leaves pendingQuestion out for a plain gated tool or nothing pending', async () => {
    const ok = (body: unknown) => ({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(body) });
    global.fetch = vi.fn(async (url: string) => {
      if (String(url).includes('/conversation')) return ok({ items: [] });
      if (String(url).endsWith('/permission')) return ok({ requestId: 'req-1', toolName: 'Bash' });
      return ok({ id: 'a1', sessionId: 'sess-1', status: 'working' });
    }) as any;
    const out = await callTool('read_agent', { agentId: 'a1' });
    expect(JSON.parse((out.content[0] as any).text)).not.toHaveProperty('pendingQuestion');
  });

  it('answer_agent without a requestId points at read_agent', async () => {
    global.fetch = vi.fn() as any;
    const out = await callTool('answer_agent', { agentId: 'a1', answers: { Choice: 'A' } });
    expect(out.isError).toBe(true);
    expect(JSON.stringify(out.content)).toContain('read_agent');
  });

  it('message_agent POSTs the text to the agent thread', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
    global.fetch = fetchMock as any;
    const out = await callTool('message_agent', { agentId: 'a1', text: 'focus on auth' });
    expect(out.isError).toBeUndefined();
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:9999/api/terminals/a1/message');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ text: 'focus on auth', source: 'coordinator' });
  });

  it('answer_agent passes the requestId with the answers', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
    global.fetch = fetchMock as any;
    const out = await callTool('answer_agent', { agentId: 'a1', requestId: 'req-7', answers: { Choice: 'A' } });
    expect(out.isError).toBeUndefined();
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:9999/api/terminals/a1/permission');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ decision: 'allow', answers: { Choice: 'A' }, requestId: 'req-7' });
  });

  it('answer_agent requires a requestId and does not call the API without one', async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock as any;
    const out = await callTool('answer_agent', { agentId: 'a1', answers: { Choice: 'A' } });
    expect(out.isError).toBe(true);
    expect(JSON.stringify(out.content)).toContain('requestId is required');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answer_agent errors when that requestId is no longer the pending question', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: false, status: 404, statusText: 'Not Found', text: async () => '{"error":"no pending permission"}' });
    global.fetch = fetchMock as any;
    const out = await callTool('answer_agent', { agentId: 'a1', requestId: 'req-old', answers: { Choice: 'A' } });
    expect(out.isError).toBe(true);
    expect(JSON.stringify(out.content)).toContain("(requestId req-old) is no longer pending. The user may have already answered it in the agent's chat.");
  });

  it('complete_agent archives a typed agent thread (DELETE) — role set, no force needed', async () => {
    const fetchMock = vi.fn()
      // 1) role lookup for the archive-protection guard
      .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ id: 'a1', config: { role: 'agent' } }) })
      // 2) DELETE archives it
      .mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
    global.fetch = fetchMock as any;
    const out = await callTool('complete_agent', { agentId: 'a1' });
    expect(out.isError).toBeUndefined();
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:9999/api/terminals/a1');
    expect(fetchMock.mock.calls[1][0]).toBe('http://localhost:9999/api/terminals/a1');
    expect(fetchMock.mock.calls[1][1].method).toBe('DELETE');
  });

  it('queue_agent parks the task in a single queued create (no seed message) and returns queued:true', async () => {
    const fetchMock = vi.fn()
      // 1) worker-defaults resolution
      .mockResolvedValueOnce(workerDefaultsOk())
      // 2) create terminal (queued) -> returns the new terminal JSON. No third (message) fetch.
      .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'q1', label: 'researcher agent' }) });
    global.fetch = fetchMock as any;

    const out = await callTool('queue_agent', { agentType: 'researcher', task: 'investigate X' });
    expect(out.isError).toBeUndefined();
    expect(JSON.parse((out.content[0] as any).text)).toEqual({ agentId: 'q1', label: 'researcher agent', queued: true });

    // Unlike spawn_agent, queueing does NOT seed a message — the task is parked in the create body.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [createUrl, createInit] = fetchMock.mock.calls[1];
    expect(createUrl).toBe('http://localhost:9999/api/sessions/sess-1/terminals');
    expect(createInit.method).toBe('POST');
    expect(JSON.parse(createInit.body)).toEqual({
      type: 'claude-code',
      label: 'researcher agent',
      queued: true,
      task: 'investigate X',
      config: { transport: 'structured', agentType: 'researcher', role: 'agent', spawnDepth: 1 },
    });
  });

  it('queue_agent forwards a mission into the create body config', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(workerDefaultsOk())
      .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'q2', label: 'implementer agent' }) });
    global.fetch = fetchMock as any;
    const out = await callTool('queue_agent', { agentType: 'implementer', task: 'do it', mission: 'Auth refactor' });
    expect(out.isError).toBeUndefined();
    expect(JSON.parse((out.content[0] as any).text)).toEqual({ agentId: 'q2', label: 'implementer agent', mission: 'Auth refactor', queued: true });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).config).toEqual({
      transport: 'structured', agentType: 'implementer', role: 'agent', mission: 'Auth refactor', spawnDepth: 1,
    });
  });

  it('queue_agent forwards dependsOn into the create body config', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(workerDefaultsOk())
      .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'q3', label: 'implementer agent' }) });
    global.fetch = fetchMock as any;
    const out = await callTool('queue_agent', { agentType: 'implementer', task: 'do it', dependsOn: 'agent-1' });
    expect(out.isError).toBeUndefined();
    expect(JSON.parse((out.content[0] as any).text)).toEqual({ agentId: 'q3', label: 'implementer agent', queued: true });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).config).toEqual({
      transport: 'structured', agentType: 'implementer', role: 'agent', dependsOn: 'agent-1', spawnDepth: 1,
    });
  });

  it('queue_agent omits dependsOn from config when not provided', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(workerDefaultsOk())
      .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'q4', label: 'researcher agent' }) });
    global.fetch = fetchMock as any;
    await callTool('queue_agent', { agentType: 'researcher', task: 'look' });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).config).toEqual({
      transport: 'structured', agentType: 'researcher', role: 'agent', spawnDepth: 1,
    });
  });

  it('queue_agent forwards an explicit model override into the create body config', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(workerDefaultsOk())
      .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'q5', label: 'implementer agent' }) });
    global.fetch = fetchMock as any;
    await callTool('queue_agent', { agentType: 'implementer', task: 'hard problem', model: 'opus' });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).config).toEqual({
      transport: 'structured', agentType: 'implementer', role: 'agent', model: 'opus', spawnDepth: 1,
    });
  });

  it('queue_agent omits model from config when not provided (tier default applies later at spawn time)', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(workerDefaultsOk())
      .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'q6', label: 'implementer agent' }) });
    global.fetch = fetchMock as any;
    await callTool('queue_agent', { agentType: 'implementer', task: 'do it' });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).config).toEqual({
      transport: 'structured', agentType: 'implementer', role: 'agent', spawnDepth: 1,
    });
  });

  it('start_agent promotes a queued agent via POST /start (no body) and returns ok', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
    global.fetch = fetchMock as any;
    const out = await callTool('start_agent', { agentId: 'q1' });
    expect(out.isError).toBeUndefined();
    expect(JSON.parse((out.content[0] as any).text)).toEqual({ ok: true, agentId: 'q1' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [startUrl, startInit] = fetchMock.mock.calls[0];
    expect(startUrl).toBe('http://localhost:9999/api/terminals/q1/start');
    expect(startInit.method).toBe('POST');
    // Promotion carries no payload — httpJson omits both body and content-type.
    expect(startInit.body).toBeUndefined();
  });

  it('returns MCP isError content (never throws) on HTTP failure', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error', text: async () => 'boom' });
    global.fetch = fetchMock as any;
    const out = await callTool('spawn_agent', { agentType: 'researcher', task: 'x' });
    expect(out.isError).toBe(true);
    expect((out.content[0] as any).text).toContain('Error:');
  });

  it('tools/call routes through handleRequest and reports unknown tools as isError', async () => {
    const res = await handleRequest({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'nope', arguments: {} } });
    const r = res!.result as any;
    expect(r.isError).toBe(true);
    expect((r.content[0] as any).text).toContain('Unknown tool');
  });

  // 4.22.0 plan, task 8: the notify tool.
  describe('notify', () => {
    it('notify posts the text to the thread\'s own route and answers "Sent."', async () => {
      process.env.DISPATCH_TERMINAL = 'self-1';
      const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ ok: true }) });
      global.fetch = fetchMock as any;
      const r = await callTool('notify', { text: 'Build is done' });
      expect(r).toEqual({ content: [{ type: 'text', text: 'Sent.' }] });
      const call = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/notify'))!;
      expect(call[0]).toBe('http://localhost:9999/api/terminals/self-1/notify');
      expect(call[1].method).toBe('POST');
      expect(JSON.parse(call[1].body)).toEqual({ text: 'Build is done' });
    });

    it('notify with no device answers the daemon\'s sentence, not "Sent." (final review D2)', async () => {
      process.env.DISPATCH_TERMINAL = 'self-1';
      const message = 'No device is set up for notifications. The notice is in Chat\'s log.';
      global.fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ ok: true, noDevice: true, message }) }) as any;
      expect(await callTool('notify', { text: 'Build is done' })).toEqual({ content: [{ type: 'text', text: message }] });
    });

    it('notify gives the limit message as an error text', async () => {
      process.env.DISPATCH_TERMINAL = 'self-1';
      const message = 'This thread sent 6 notices in the last hour. That is the limit. Try again later.';
      global.fetch = vi.fn().mockResolvedValueOnce({ ok: false, status: 429, statusText: 'Too Many Requests', text: async () => JSON.stringify({ error: 'rate_limited', message }) }) as any;
      const r = await callTool('notify', { text: 'again' });
      expect(r.isError).toBe(true);
      expect((r.content[0] as any).text).toContain('That is the limit');
    });

    it('notify refuses an empty text with no call to the daemon', async () => {
      process.env.DISPATCH_TERMINAL = 'self-1';
      const fetchMock = vi.fn();
      global.fetch = fetchMock as any;
      for (const text of [' ', '', 'a'.repeat(501), 42]) {
        const r = await callTool('notify', { text });
        expect(r.isError).toBe(true);
        expect((r.content[0] as any).text).toContain('text must be 1 to 500 characters.');
      }
      expect(fetchMock.mock.calls.filter(([u]) => String(u).includes('/notify'))).toHaveLength(0);
    });

    it('the tool description says when to use it, and the schema has text only', () => {
      const tool = TOOLS.find((t) => t.name === 'notify') as any;
      expect(tool.description).toBe('Send the owner one short notification on their phone, and one line in Chat\'s log. Use it only when the owner asked to be told about something (for example "tell me when the build is done"). Do not use it for a status report or for a question: report_status does that. Limit: 6 in one hour for each thread.');
      expect(tool.inputSchema).toEqual({ type: 'object', properties: { text: { type: 'string', description: 'What to tell the owner: 1 to 500 characters of plain text.' } }, required: ['text'] });
    });
  });

  describe('report_status', () => {
    it('report_status posts the declaration for the CALLING thread', async () => {
      process.env.DISPATCH_TERMINAL = 'self-1';
      const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, status: 204, text: async () => '' });
      global.fetch = fetchMock as any;

      const out = await callTool('report_status', { state: 'needs_you', summary: 'need a decision', ask: 'Which provider?' });

      expect(out.isError).toBeFalsy();
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toContain('/api/terminals/self-1/report-status');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toEqual({ state: 'needs_you', summary: 'need a decision', ask: 'Which provider?' });
      // The result tells the model its turn is over (2026-11-06): a model that continues after any
      // tool result otherwise invents the next user question and answers it.
      const { ok, note } = JSON.parse((out.content[0] as any).text);
      expect(ok).toBe(true);
      expect(note).toMatch(/call no other tool/i);
      expect(note).toMatch(/question nobody asked/i);
      // ...but it must not ask for an EMPTY last message (2026-11-11): Claude Code answers an empty
      // last message with "Your previous response had no visible output", and the model then wrote
      // its whole answer a second time. One short closing line, never a repeat.
      expect(note).toMatch(/one short closing line/i);
      expect(note).toMatch(/do not repeat/i);
      expect(note).not.toMatch(/write nothing more/i);
      const tool = TOOLS.find((t) => t.name === 'report_status') as any;
      expect(tool.description).toMatch(/call no other tool/i);
      expect(tool.description).toMatch(/one short closing line/i);
      expect(tool.description).not.toMatch(/write nothing more/i);
      for (const t of [note, tool.description]) {
        expect(t).toMatch(/if you have not written your reply yet, write it now/i);
        expect(t).toMatch(/question nobody asked/i);
        expect(t).toMatch(/empty message/i);
      }
    });

    it('report_status refuses to report on another thread', async () => {
      process.env.DISPATCH_TERMINAL = 'self-1';
      const out = await callTool('report_status', { state: 'done', summary: 'x', id: 'other-thread' } as any);
      // `id` is not in the schema and must be ignored — the URL is always the caller's own.
      expect(String((out.content[0] as any).text)).not.toContain('other-thread');
    });
  });

  // --- peer/thread tools: widen scope to every thread in the project, plus watch subs ---

  describe('list_threads', () => {
    it('includes plain (role-less) threads alongside typed agents and marks isSelf', async () => {
      process.env.DISPATCH_TERMINAL = 'self-1';
      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify([
          { id: 'self-1', label: 'My Thread', type: 'claude-code', status: 'working', lastActivityAt: 't1', config: {} },
          { id: 'a1', label: 'researcher agent', type: 'claude-code', status: 'idle', lastActivityAt: 't2', config: { role: 'agent', agentType: 'researcher' } },
          { id: 'c1', label: 'Overseer', type: 'claude-code', status: 'idle', lastActivityAt: 't3', config: { role: 'coordinator' } },
        ]),
      });
      global.fetch = fetchMock as any;

      const out = await callTool('list_threads', {});
      expect(out.isError).toBeUndefined();
      expect(JSON.parse((out.content[0] as any).text)).toEqual([
        { id: 'self-1', label: 'My Thread', type: 'claude-code', role: null, agentType: null, status: 'working', projectId: 'sess-1', lastActivityAt: 't1', isSelf: true },
        { id: 'a1', label: 'researcher agent', type: 'claude-code', role: 'agent', agentType: 'researcher', status: 'idle', projectId: 'sess-1', lastActivityAt: 't2', isSelf: false },
        { id: 'c1', label: 'Overseer', type: 'claude-code', role: 'coordinator', agentType: null, status: 'idle', projectId: 'sess-1', lastActivityAt: 't3', isSelf: false },
      ]);
      expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:9999/api/sessions/sess-1/terminals');
    });

    it('marks isSelf false for every row when DISPATCH_TERMINAL is unset (no crash)', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify([
          { id: 'p1', label: 'Plain', type: 'claude-code', status: 'idle', lastActivityAt: 't1', config: {} },
        ]),
      });
      global.fetch = fetchMock as any;
      const out = await callTool('list_threads', {});
      expect(JSON.parse((out.content[0] as any).text)[0].isSelf).toBe(false);
    });
  });

  describe('read_thread', () => {
    it('returns the transcript tail for any thread after a project check', async () => {
      const fetchMock = vi.fn()
        // 1) assertInProject -> GET /api/terminals/:id
        .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ id: 'p1', sessionId: 'sess-1', status: 'idle' }) })
        // 2) GET conversation
        .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ items: [
          { kind: 'assistant', text: 'Did the thing' },
          { kind: 'tool', toolName: 'Edit' },
        ] }) });
      global.fetch = fetchMock as any;

      const out = await callTool('read_thread', { id: 'p1' });
      expect(out.isError).toBeUndefined();
      expect(JSON.parse((out.content[0] as any).text)).toEqual({ id: 'p1', status: 'idle', output: expect.stringMatching(/^\[\[\[UNTRUSTED ([0-9a-f]{16}) from thread p1[^\n]*\n+Did the thing\n\[\[\[END UNTRUSTED \1\]\]\]$/), tools: ['Edit'] });
      expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:9999/api/terminals/p1');
      expect(fetchMock.mock.calls[1][0]).toBe('http://localhost:9999/api/terminals/p1/conversation?limit=500');
    });

    it('honors an explicit tail as the conversation limit', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ id: 'p1', sessionId: 'sess-1', status: 'idle' }) })
        .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ items: [] }) });
      global.fetch = fetchMock as any;
      await callTool('read_thread', { id: 'p1', tail: 20 });
      expect(fetchMock.mock.calls[1][0]).toBe('http://localhost:9999/api/terminals/p1/conversation?limit=20');
    });

    it("reads a thread of another project: the daemon decides, the client no longer stops it (PK-5, 2026-11-06)", async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ id: 'foreign-1', sessionId: 'other-sess', status: 'idle', label: 'Other Thread' }) })
        .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ items: [{ kind: 'assistant', text: 'from B' }] }) });
      global.fetch = fetchMock as any;
      const out = await callTool('read_thread', { id: 'foreign-1' });
      expect(out.isError).toBeUndefined();
      expect(JSON.parse((out.content[0] as any).text).output).toContain('from B');
      expect(fetchMock.mock.calls[1][0]).toBe('http://localhost:9999/api/terminals/foreign-1/conversation?limit=500');
    });

    it('rejects an unknown id (404) with a clean error', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce({ ok: false, status: 404, statusText: 'Not Found', text: async () => JSON.stringify({ error: 'Terminal not found' }) });
      global.fetch = fetchMock as any;
      const out = await callTool('read_thread', { id: 'nope' });
      expect(out.isError).toBe(true);
      expect((out.content[0] as any).text).toBe('Error: nope is not a thread Dispatch knows');
    });
  });

  describe('message_thread', () => {
    it('POSTs the text to the thread after a project check', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ id: 'p1', sessionId: 'sess-1' }) })
        .mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
      global.fetch = fetchMock as any;
      const out = await callTool('message_thread', { id: 'p1', text: 'hey, status?' });
      expect(out.isError).toBeUndefined();
      expect(fetchMock.mock.calls[1][0]).toBe('http://localhost:9999/api/terminals/p1/message');
      expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ text: 'hey, status?', source: 'coordinator' });
    });

    it('POSTs to a thread of another project too (PK-5, 2026-11-06); the daemon adds the sender line', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ id: 'foreign-1', sessionId: 'other-sess' }) })
        .mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
      global.fetch = fetchMock as any;
      const out = await callTool('message_thread', { id: 'foreign-1', text: 'hi' });
      expect(out.isError).toBeUndefined();
      expect(fetchMock.mock.calls[1][0]).toBe('http://localhost:9999/api/terminals/foreign-1/message');
    });
  });

  describe('watch_thread', () => {
    it('POSTs to /api/watches with the caller as watcherTerminalId after a project check', async () => {
      process.env.DISPATCH_TERMINAL = 'self-1';
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ id: 'p1', sessionId: 'sess-1' }) })
        .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'watch-1' }) });
      global.fetch = fetchMock as any;

      const out = await callTool('watch_thread', { id: 'p1', when: 'idle', note: 'review its diff' });
      expect(out.isError).toBeUndefined();
      expect(JSON.parse((out.content[0] as any).text)).toEqual({ watchId: 'watch-1' });
      expect(fetchMock.mock.calls[1][0]).toBe('http://localhost:9999/api/watches');
      expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
        watcherTerminalId: 'self-1', targetTerminalId: 'p1', criteria: 'idle', note: 'review its diff',
      });
    });

    it('rejects a foreign-project id with the project error before registering a watch', async () => {
      process.env.DISPATCH_TERMINAL = 'self-1';
      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ id: 'foreign-1', sessionId: 'other-sess' }),
      });
      global.fetch = fetchMock as any;
      const out = await callTool('watch_thread', { id: 'foreign-1', when: 'idle' });
      expect(out.isError).toBe(true);
      expect((out.content[0] as any).text).toBe('Error: foreign-1 is not a thread in this project');
      expect(fetchMock).toHaveBeenCalledTimes(1); // no POST /api/watches for a foreign thread
    });

    it('fails clearly when DISPATCH_TERMINAL is unset, without calling the daemon', async () => {
      // No DISPATCH_TERMINAL set (beforeEach deletes it) — an old-style injection.
      const fetchMock = vi.fn();
      global.fetch = fetchMock as any;
      const out = await callTool('watch_thread', { id: 'p1', when: 'idle' });
      expect(out.isError).toBe(true);
      expect((out.content[0] as any).text).toContain('DISPATCH_TERMINAL');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('surfaces a 429 from the endpoint as a clear watch-limit message', async () => {
      process.env.DISPATCH_TERMINAL = 'self-1';
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ id: 'p1', sessionId: 'sess-1' }) })
        .mockResolvedValueOnce({ ok: false, status: 429, statusText: 'Too Many Requests', text: async () => JSON.stringify({ error: 'watcher already has 20 live watches (max) — remove one before adding another' }) });
      global.fetch = fetchMock as any;
      const out = await callTool('watch_thread', { id: 'p1', when: 'idle' });
      expect(out.isError).toBe(true);
      expect((out.content[0] as any).text.toLowerCase()).toContain('watch limit');
    });
  });

  describe('unwatch_thread', () => {
    it('DELETEs the watch by id, scoped to the caller as watcher', async () => {
      process.env.DISPATCH_TERMINAL = 'self-1';
      const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ ok: true }) });
      global.fetch = fetchMock as any;
      const out = await callTool('unwatch_thread', { watchId: 'watch-1' });
      expect(out.isError).toBeUndefined();
      expect(JSON.parse((out.content[0] as any).text)).toEqual({ ok: true });
      expect(fetchMock.mock.calls[0][1].method).toBe('DELETE');
      const url = new URL(fetchMock.mock.calls[0][0]);
      expect(url.origin + url.pathname).toBe('http://localhost:9999/api/watches/watch-1');
      expect(url.searchParams.get('watcher')).toBe('self-1');
    });

    it('surfaces a 404 as a clear error', async () => {
      process.env.DISPATCH_TERMINAL = 'self-1';
      const fetchMock = vi.fn().mockResolvedValueOnce({ ok: false, status: 404, statusText: 'Not Found', text: async () => JSON.stringify({ error: 'watch not found' }) });
      global.fetch = fetchMock as any;
      const out = await callTool('unwatch_thread', { watchId: 'nope' });
      expect(out.isError).toBe(true);
      expect((out.content[0] as any).text).toContain('watch not found');
    });

    it('fails clearly when DISPATCH_TERMINAL is unset, without calling the daemon', async () => {
      // No DISPATCH_TERMINAL set (beforeEach deletes it) — an old-style injection.
      const fetchMock = vi.fn();
      global.fetch = fetchMock as any;
      const out = await callTool('unwatch_thread', { watchId: 'watch-1' });
      expect(out.isError).toBe(true);
      expect((out.content[0] as any).text).toContain('DISPATCH_TERMINAL');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('list_watches', () => {
    it('GETs /api/watches for the caller and returns watching + watchedBy', async () => {
      process.env.DISPATCH_TERMINAL = 'self-1';
      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({
          watching: [{ id: 'w1', target_terminal_id: 'p1' }],
          watchedBy: [{ id: 'w2', watcher_terminal_id: 'p2' }],
        }),
      });
      global.fetch = fetchMock as any;
      const out = await callTool('list_watches', {});
      expect(out.isError).toBeUndefined();
      expect(JSON.parse((out.content[0] as any).text)).toEqual({
        watching: [{ id: 'w1', target_terminal_id: 'p1' }],
        watchedBy: [{ id: 'w2', watcher_terminal_id: 'p2' }],
      });
      const url = new URL(fetchMock.mock.calls[0][0]);
      expect(url.origin + url.pathname).toBe('http://localhost:9999/api/watches');
      expect(url.searchParams.get('watcher')).toBe('self-1');
      expect(url.searchParams.get('target')).toBe('self-1');
    });

    it('fails clearly when DISPATCH_TERMINAL is unset, without calling the daemon', async () => {
      const fetchMock = vi.fn();
      global.fetch = fetchMock as any;
      const out = await callTool('list_watches', {});
      expect(out.isError).toBe(true);
      expect((out.content[0] as any).text).toContain('DISPATCH_TERMINAL');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  // --- Task 6 guards: spawn depth, pair rate limit, self-target, archive protection ---

  describe('spawn depth guard (spawn_agent / queue_agent)', () => {
    it('spawn_agent refuses at max depth and never calls the daemon', async () => {
      process.env.DISPATCH_SPAWN_DEPTH = '3'; // exactly at MAX_SPAWN_DEPTH
      const fetchMock = vi.fn();
      global.fetch = fetchMock as any;
      const out = await callTool('spawn_agent', { agentType: 'researcher', task: 'go deeper' });
      expect(out.isError).toBe(true);
      expect((out.content[0] as any).text.toLowerCase()).toContain('depth');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('spawn_agent allows one below the cap and stamps spawnDepth = parent + 1 on the child', async () => {
      process.env.DISPATCH_SPAWN_DEPTH = '2'; // one below MAX_SPAWN_DEPTH (3)
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(workerDefaultsOk())
        .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'deep-1', label: 'researcher agent' }) })
        .mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
      global.fetch = fetchMock as any;
      const out = await callTool('spawn_agent', { agentType: 'researcher', task: 'go deeper' });
      expect(out.isError).toBeUndefined();
      expect(JSON.parse(fetchMock.mock.calls[1][1].body).config.spawnDepth).toBe(3);
    });

    it('queue_agent refuses at max depth and never calls the daemon', async () => {
      process.env.DISPATCH_SPAWN_DEPTH = '3';
      const fetchMock = vi.fn();
      global.fetch = fetchMock as any;
      const out = await callTool('queue_agent', { agentType: 'researcher', task: 'go deeper' });
      expect(out.isError).toBe(true);
      expect((out.content[0] as any).text.toLowerCase()).toContain('depth');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('a caller with no DISPATCH_SPAWN_DEPTH set is treated as depth 0 (root) and its child is stamped depth 1', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(workerDefaultsOk())
        .mockResolvedValueOnce({ ok: true, status: 201, statusText: 'Created', text: async () => JSON.stringify({ id: 'root-child', label: 'researcher agent' }) })
        .mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
      global.fetch = fetchMock as any;
      await callTool('spawn_agent', { agentType: 'researcher', task: 'x' });
      expect(JSON.parse(fetchMock.mock.calls[1][1].body).config.spawnDepth).toBe(1);
    });
  });

  describe('pair rate limit guard (message_agent / message_thread)', () => {
    it('message_agent allows the 10th message to a target and refuses the 11th', async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
      global.fetch = fetchMock as any;
      for (let i = 0; i < 10; i++) {
        const out = await callTool('message_agent', { agentId: 'rl-target-agent', text: `msg ${i}` });
        expect(out.isError).toBeUndefined();
      }
      const eleventh = await callTool('message_agent', { agentId: 'rl-target-agent', text: 'msg 11' });
      expect(eleventh.isError).toBe(true);
      expect((eleventh.content[0] as any).text.toLowerCase()).toContain('rate limit');
      expect(fetchMock).toHaveBeenCalledTimes(10); // the 11th never hit the network
    });

    it('message_thread shares the same limiter keyed on (sender, target) as message_agent', async () => {
      // Genuinely cross-tool: same (sender, target) pair split across BOTH tools — 5 sent
      // via message_agent, 5 via message_thread. If the limiter were per-tool (not shared),
      // both would still be under their own 10-cap and the 11th (from either tool) would
      // wrongly succeed. Asserting it's refused proves one shared counter, not two.
      process.env.DISPATCH_TERMINAL = 'self-cross-tool';
      const fetchMock = vi.fn()
        // message_thread does an assertInProject GET before each message POST; message_agent
        // has no GET, so this generic 200 body (with a matching sessionId) is safe for both.
        .mockResolvedValue({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ id: 'cross-target-shared', sessionId: 'sess-1' }) });
      global.fetch = fetchMock as any;
      for (let i = 0; i < 5; i++) {
        const out = await callTool('message_agent', { agentId: 'cross-target-shared', text: `msg ${i}` });
        expect(out.isError).toBeUndefined();
      }
      for (let i = 5; i < 10; i++) {
        const out = await callTool('message_thread', { id: 'cross-target-shared', text: `msg ${i}` });
        expect(out.isError).toBeUndefined();
      }
      // The 11th overall, sent via message_thread, must be refused...
      const eleventh = await callTool('message_thread', { id: 'cross-target-shared', text: 'msg 11' });
      expect(eleventh.isError).toBe(true);
      expect((eleventh.content[0] as any).text.toLowerCase()).toContain('rate limit');
      // ...and so must the next one via message_agent — same pair, same shared counter.
      const twelfth = await callTool('message_agent', { agentId: 'cross-target-shared', text: 'msg 12' });
      expect(twelfth.isError).toBe(true);
      expect((twelfth.content[0] as any).text.toLowerCase()).toContain('rate limit');
    });
  });

  describe('self-target guard (watch_thread / message_* / complete_agent)', () => {
    it('message_agent refuses to message itself', async () => {
      process.env.DISPATCH_TERMINAL = 'self-x';
      const fetchMock = vi.fn();
      global.fetch = fetchMock as any;
      const out = await callTool('message_agent', { agentId: 'self-x', text: 'hi' });
      expect(out.isError).toBe(true);
      expect((out.content[0] as any).text.toLowerCase()).toContain('yourself');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('message_thread refuses to message itself', async () => {
      process.env.DISPATCH_TERMINAL = 'self-x';
      const fetchMock = vi.fn();
      global.fetch = fetchMock as any;
      const out = await callTool('message_thread', { id: 'self-x', text: 'hi' });
      expect(out.isError).toBe(true);
      expect((out.content[0] as any).text.toLowerCase()).toContain('yourself');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('watch_thread refuses to watch itself', async () => {
      process.env.DISPATCH_TERMINAL = 'self-x';
      const fetchMock = vi.fn();
      global.fetch = fetchMock as any;
      const out = await callTool('watch_thread', { id: 'self-x', when: 'idle' });
      expect(out.isError).toBe(true);
      expect((out.content[0] as any).text.toLowerCase()).toContain('yourself');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('complete_agent refuses to complete itself', async () => {
      process.env.DISPATCH_TERMINAL = 'self-x';
      const fetchMock = vi.fn();
      global.fetch = fetchMock as any;
      const out = await callTool('complete_agent', { agentId: 'self-x' });
      expect(out.isError).toBe(true);
      expect((out.content[0] as any).text.toLowerCase()).toContain('yourself');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('complete_agent archive protection', () => {
    it('refuses to archive a plain (role-less) thread without force', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ id: 'p1', config: {} }),
      });
      global.fetch = fetchMock as any;
      const out = await callTool('complete_agent', { agentId: 'p1' });
      expect(out.isError).toBe(true);
      expect((out.content[0] as any).text.toLowerCase()).toContain('force');
      expect(fetchMock).toHaveBeenCalledTimes(1); // role lookup only — no DELETE
    });

    it('archives a plain (role-less) thread when force:true is passed', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ id: 'p1', config: {} }) })
        .mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
      global.fetch = fetchMock as any;
      const out = await callTool('complete_agent', { agentId: 'p1', force: true });
      expect(out.isError).toBeUndefined();
      expect(fetchMock.mock.calls[1][1].method).toBe('DELETE');
    });

    it('archives a typed agent (role set) without force', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ id: 'a1', config: { role: 'coordinator' } }) })
        .mockResolvedValueOnce({ ok: true, status: 204, statusText: 'No Content', text: async () => '' });
      global.fetch = fetchMock as any;
      const out = await callTool('complete_agent', { agentId: 'a1' });
      expect(out.isError).toBeUndefined();
      expect(fetchMock.mock.calls[1][1].method).toBe('DELETE');
    });
  });

  it('complete_agent tool schema exposes a force flag defaulting to false-ish behavior', async () => {
    const tool = TOOLS.find((t) => t.name === 'complete_agent') as any;
    expect(tool.inputSchema.properties.force).toBeTruthy();
    expect(tool.inputSchema.required).toEqual(['agentId']); // force is optional
  });

  // Monday check 2026-10-12: a stored title counts for ledger_add_from_agent; a parked item takes a later answer.
  it('ledger_add_from_agent needs only the id; ledger_resolve tells how to answer a parked item', () => {
    const send = TOOLS.find((t) => t.name === 'ledger_add_from_agent') as any;
    expect(send.inputSchema.required).toEqual(['id']);
    expect(send.description).toContain('(a title you set before with ledger_set_title counts)');
    expect(send.inputSchema.properties.title.description).toContain('Required unless you set one before with ledger_set_title.');
    const resolve = TOOLS.find((t) => t.name === 'ledger_resolve') as any;
    expect(resolve.description).toContain('A parked item can still take the answer later: set it to "answered" with the user\'s words from after the park.');
  });
});

describe('agency-mcp plugin_list and skill_list (read-only)', () => {
  const origFetch = global.fetch; const origApi = process.env.DISPATCH_API;
  beforeEach(() => { process.env.DISPATCH_API = 'http://localhost:9999'; });
  afterEach(() => { global.fetch = origFetch; if (origApi === undefined) delete process.env.DISPATCH_API; else process.env.DISPATCH_API = origApi; vi.restoreAllMocks(); });

  it('plugin_list and skill_list read the daemon lists and shape them for the model', async () => {
    const answers: Record<string, unknown> = {
      '/api/plugins': { plugins: [{ id: 'previews', name: 'Previews', version: '1.0.0', enabled: true, bundled: true }, { id: 'hello', name: 'Hello', version: '1.1.0', enabled: false, install: { marketplace: 'u' } }, { id: 'mine', name: 'Mine', version: '0.1.0', enabled: true }] },
      '/api/skills': { skills: [{ id: 'tidy', name: 'Tidy', version: '0.1.0', description: 'tidy helps', enabled: true, text: '…' }] },
    };
    global.fetch = vi.fn().mockImplementation(async (url: string) => ({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(answers[new URL(url).pathname] ?? null) })) as any;
    const plugins = await callTool('plugin_list', {});
    expect(JSON.parse((plugins.content[0] as any).text)).toEqual([
      { id: 'previews', name: 'Previews', version: '1.0.0', enabled: true, source: 'bundled' },
      { id: 'hello', name: 'Hello', version: '1.1.0', enabled: false, source: 'installed' },
      { id: 'mine', name: 'Mine', version: '0.1.0', enabled: true, source: 'local' },
    ]);
    const skills = await callTool('skill_list', {});
    expect(JSON.parse((skills.content[0] as any).text)).toEqual([{ id: 'tidy', name: 'Tidy', version: '0.1.0', description: 'tidy helps', enabled: true }]);
  });
});

describe('agency-mcp post_image', () => {
  // post_image sandboxes to process.cwd() (the coordinator's project root). Run each case
  // inside a throwaway dir we chdir into, so a relative path resolves there and "outside the
  // working dir" is meaningful — restored + cleaned up after each test.
  let tmpDir: string;
  let prevCwd: string;
  // A 1×1 transparent PNG. The exact bytes are irrelevant — we only assert the base64 round-trips.
  const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pV4AAAAAElFTkSuQmCC';

  const origFetch = global.fetch;
  const origApi = process.env.DISPATCH_API;
  const origSession = process.env.DISPATCH_SESSION;
  beforeEach(() => {
    prevCwd = process.cwd();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agency-postimg-'));
    process.chdir(tmpDir);
    // post_image also posts a preview (best effort); the daemon is not there in these cases.
    process.env.DISPATCH_API = 'http://localhost:9999';
    process.env.DISPATCH_SESSION = 'sess-1';
    global.fetch = vi.fn().mockRejectedValue(new Error('daemon down')) as any;
  });
  afterEach(() => {
    process.chdir(prevCwd);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    global.fetch = origFetch;
    if (origApi === undefined) delete process.env.DISPATCH_API; else process.env.DISPATCH_API = origApi;
    if (origSession === undefined) delete process.env.DISPATCH_SESSION; else process.env.DISPATCH_SESSION = origSession;
  });

  it('also posts the image to the Previews plugin (a file reference, then a document), and still returns the image when that fails', async () => {
    fs.writeFileSync(path.join(process.cwd(), 'shot.png'), Buffer.from(PNG_BASE64, 'base64'));
    const down = await callTool('post_image', { path: 'shot.png', alt: 'the result' });
    expect(down.isError).toBeUndefined();
    expect((down.content[0] as any).type).toBe('image');
    const answers = [{ fileId: 'f-1', name: 'shot.png', mime: 'image/png', size: 3 }, { key: 'preview:x' }];
    global.fetch = vi.fn().mockImplementation(async () => ({ ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(answers.shift()) })) as any;
    const out = await callTool('post_image', { path: 'shot.png', alt: 'the result' });
    expect((out.content[0] as any).type).toBe('image');
    const calls = (global.fetch as any).mock.calls as [string, any][];
    expect(calls[0][0]).toBe('http://localhost:9999/api/plugins/previews/files');
    expect(JSON.parse(calls[0][1].body)).toEqual({ path: path.resolve(process.cwd(), 'shot.png') });
    expect(calls[1][0]).toMatch(/^http:\/\/localhost:9999\/api\/plugins\/previews\/data\/preview:[0-9a-f-]{36}$/);
    expect(calls[1][1].method).toBe('PUT');
    expect(JSON.parse(calls[1][1].body).value).toMatchObject({ sessionId: 'sess-1', title: 'the result', files: [{ fileId: 'f-1', name: 'shot.png', mime: 'image/png', size: 3 }], seenAt: null });
  });

  it('reads an image file and returns an MCP image content block (base64 + mime + alt)', async () => {
    fs.writeFileSync(path.join(process.cwd(), 'shot.png'), Buffer.from(PNG_BASE64, 'base64'));
    const out = await callTool('post_image', { path: 'shot.png', alt: 'a screenshot' });
    expect(out.isError).toBeUndefined();
    expect(out.content).toHaveLength(1);
    const block = out.content[0] as any;
    expect(block.type).toBe('image');
    expect(block.mimeType).toBe('image/png');
    expect(block.data).toBe(PNG_BASE64);
    expect(block.alt).toBe('a screenshot');
  });

  it('resolves an in-tree subdir path (e.g. .dispatch/inbox) and infers mime from extension', async () => {
    const dir = path.join(process.cwd(), '.dispatch', 'inbox');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'chart.webp'), Buffer.from(PNG_BASE64, 'base64'));
    const out = await callTool('post_image', { path: '.dispatch/inbox/chart.webp' });
    expect(out.isError).toBeUndefined();
    const block = out.content[0] as any;
    expect(block.type).toBe('image');
    expect(block.mimeType).toBe('image/webp');
    expect(block.alt).toBeUndefined();
  });

  it('rejects a path that escapes the working dir (sandbox)', async () => {
    const out = await callTool('post_image', { path: '../escape.png' });
    expect(out.isError).toBe(true);
    expect((out.content[0] as any).text).toContain('outside the working directory');
  });

  it('rejects an unsupported (non-image) extension before reading it', async () => {
    fs.writeFileSync(path.join(process.cwd(), 'notes.txt'), 'hello');
    const out = await callTool('post_image', { path: 'notes.txt' });
    expect(out.isError).toBe(true);
    expect((out.content[0] as any).text).toContain('unsupported image type');
  });

  it('reports a missing path as isError (never throws)', async () => {
    const out = await callTool('post_image', {});
    expect(out.isError).toBe(true);
    expect((out.content[0] as any).text).toContain('path is required');
  });

  it('reports a non-existent in-tree file as isError', async () => {
    const out = await callTool('post_image', { path: 'gone.png' });
    expect(out.isError).toBe(true);
  });

  it('refuses an image that is a symlink to a file outside the working dir (SEC-12)', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agency-postimg-outside-'));
    try {
      fs.writeFileSync(path.join(outsideDir, 'key.png'), 'PRIVATE-KEY-BYTES');
      fs.symlinkSync(path.join(outsideDir, 'key.png'), path.join(process.cwd(), 'x.png'));
      fs.symlinkSync(outsideDir, path.join(process.cwd(), 'linkdir'));
      for (const p of ['x.png', 'linkdir/key.png']) {
        const out = await callTool('post_image', { path: p });
        expect(out.isError, p).toBe(true);
        expect((out.content[0] as any).text).toContain('outside the working directory');
      }
    } finally { fs.rmSync(outsideDir, { recursive: true, force: true }); }
  });

  it('still posts an image reached through a symlink that stays inside the working dir', async () => {
    fs.writeFileSync(path.join(process.cwd(), 'real.png'), Buffer.from(PNG_BASE64, 'base64'));
    fs.symlinkSync(path.join(process.cwd(), 'real.png'), path.join(process.cwd(), 'alias.png'));
    const out = await callTool('post_image', { path: 'alias.png' });
    expect(out.isError).toBeUndefined();
    expect((out.content[0] as any).type).toBe('image');
  });
});

