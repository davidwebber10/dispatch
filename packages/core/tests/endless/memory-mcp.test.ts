import { describe, it, expect, vi, afterEach } from 'vitest';
import { callTool, handleRequest, TOOLS } from '../../src/endless/memory-mcp.js';
import { CARD_FIELDS_SCHEMA } from '../../src/overseer/agency-shared.js';
import { resetMemoryReaderCache } from '../../src/endless/memory-reader-tools.js';

afterEach(() => vi.unstubAllGlobals());

const ROW = { status: 'idle', config: { origin: 'endless' } };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('memory MCP server', () => {
  it('lists the stage-1 tools, then the thread and ledger tools, as fixed text', async () => {
    // Memory off (the daemon refuses the reader route): no memory read tools (memory-reader-tools.test.ts).
    resetMemoryReaderCache();
    vi.stubGlobal('fetch', vi.fn(async () => json(403, { error: 'Memory is off.' })));
    const res = await handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect((res!.result as any).tools.map((t: any) => t.name)).toEqual([
      'zoom', 'date', 'list_threads', 'read_thread',
      'spawn_agent', 'message_thread', 'read_agent',
      'ledger_list', 'ledger_show', 'ledger_add', 'ledger_resolve', 'ledger_set_title',
    ]);
    expect(TOOLS[0].description).toBe('Open the line id+n of the view into the two lines of n/2 under it; n = 1 gives the message whole.');
    expect(TOOLS[1].description).toBe('The date and time of message id.');
    const all = JSON.stringify(TOOLS);
    expect(all).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(all).not.toContain('DISPATCH_SESSION');
    for (const t of TOOLS) {
      if (t.name === 'spawn_agent' || t.name.startsWith('ledger_')) expect((t.inputSchema as any).required).toContain('project');
    }
  });

  it('zoom returns text and image content blocks', async () => {
    const fetchMock = vi.fn(async () => json(200, { text: '#0 user: hi', images: [{ mimeType: 'image/png', data: 'AAA=' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const r = await callTool('zoom', { id: 0, n: 1 });
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toMatch(/\/api\/endless\/zoom\?id=0&n=1$/);
    expect(r.content).toEqual([{ type: 'text', text: '#0 user: hi' }, { type: 'image', data: 'AAA=', mimeType: 'image/png' }]);
    expect(r.isError).toBeUndefined();
  });

  it('reports a daemon error as an MCP error, never a crash', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(400, { error: 'n must be a power of 2 and id a multiple of n' })));
    const r = await callTool('zoom', { id: 0, n: 3 });
    expect(r.isError).toBe(true);
    expect((r.content[0] as any).text).toMatch(/power of 2/);
  });

  it('read_thread reads the daemon thread route: the messages, oldest first, as one untrusted block', async () => {
    const fetchMock = vi.fn(async (url: any) => String(url).includes('/api/endless/thread?')
      ? json(200, { id: 't1-full', label: 'L', projectName: 'P', status: 'waiting', messages: [{ role: 'user', text: 'go' }, { role: 'assistant', text: 'one' }, { role: 'assistant', text: 'two' }], tools: ['Bash'] })
      : json(200, ROW));
    vi.stubGlobal('fetch', fetchMock);
    const r = await callTool('read_thread', { id: 't1', tail: 6 });
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/api\/endless\/thread\?id=t1&tail=6$/);
    const out = JSON.parse((r.content[0] as any).text);
    expect(out).toMatchObject({ id: 't1-full', label: 'L', project: 'P', status: 'waiting', tools: ['Bash'] });
    expect(out.output).toMatch(/^\[\[\[UNTRUSTED ([0-9a-f]{16}) from thread t1-full[^\n]*\n+\[user\] go\n\n\[assistant\] one\n\n\[assistant\] two\n\[\[\[END UNTRUSTED \1\]\]\]$/);
  });

  it('read_thread fails with the daemon error for an unknown id, never "no output"', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(404, { error: 'No thread has the id "e1082123". Use a full id or a unique prefix of one from list_threads.' })));
    const r = await callTool('read_thread', { id: 'e1082123' });
    expect(r.isError).toBe(true);
    expect((r.content[0] as any).text).toMatch(/No thread has the id "e1082123"/);
  });

  it('read_agent reads the same route under agentId', async () => {
    const fetchMock = vi.fn(async (url: any) => String(url).includes('/api/endless/thread?')
      ? json(200, { id: 'a-full', status: 'working', messages: [], tools: ['Bash'] })
      : json(200, ROW));
    vi.stubGlobal('fetch', fetchMock);
    const out = JSON.parse(((await callTool('read_agent', { agentId: 'a1' })).content[0] as any).text);
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/api\/endless\/thread\?id=a1&tail=10$/);
    expect(out).toMatchObject({ agentId: 'a-full', status: 'working', tools: ['Bash'] });
    expect(out.output).toMatch(/no message yet.*Bash/);
  });

  it('list_threads sends its filters, and by default asks for the small list', async () => {
    const fetchMock = vi.fn(async (_url: string) => json(200, { threads: [], total: 0, matched: 0 }));
    vi.stubGlobal('fetch', fetchMock);
    await callTool('list_threads', {});
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/api\/endless\/threads\?view=list$/);
    await callTool('list_threads', { project: 'Mossad', status: ['working', 'waiting'], since: '7d', query: 'gen', limit: 5, all: true });
    expect(String(fetchMock.mock.calls[1][0])).toMatch(/\/api\/endless\/threads\?view=list&project=Mossad&status=working%2Cwaiting&since=7d&query=gen&limit=5&all=1$/);
  });

  const calls = (m: ReturnType<typeof vi.fn>) =>
    m.mock.calls.map((c) => [String(c[0]).replace(/^http:\/\/localhost:\d+/, ''), (c[1] as RequestInit | undefined)?.method ?? 'GET']);
  /** A fetch that answers by URL: the first key that the URL ends with (or, for /conversation, includes). */
  const routes = (table: Record<string, Response>) => vi.fn(async (url: any) => {
    const u = String(url).replace(/^http:\/\/localhost:\d+/, '').split('?')[0];
    const hit = Object.keys(table).find((k) => u.endsWith(k));
    if (!hit) throw new Error(`unrouted ${u}`);
    return table[hit].clone();
  });
  const bodyOf = (m: ReturnType<typeof vi.fn>, k: number) => JSON.parse(String((m.mock.calls[k][1] as RequestInit).body));

  it('spawn_agent resolves the project, creates a Chat thread there with the Control Plane defaults, arms its report, then sends the task', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, { id: 's1', name: 'salsify', folder: '/w/salsify' }))
      .mockResolvedValueOnce(json(200, { harness: 'claude-code', available: true }))
      .mockResolvedValueOnce(json(201, { id: 't9', label: 'Fix login' }))
      .mockResolvedValueOnce(json(200, { armed: true }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const r = await callTool('spawn_agent', { project: 'salsify', agentType: 'implementer', name: 'Fix login', task: 'Fix the login bug in /w/salsify/src/login.ts' });
    expect(r.isError).toBeUndefined();
    expect(JSON.parse((r.content[0] as any).text)).toEqual({ agentId: 't9', label: 'Fix login', project: 'salsify', projectId: 's1', folder: '/w/salsify' });
    expect(calls(fetchMock)).toEqual([
      ['/api/endless/project?ref=salsify', 'GET'],
      ['/api/sessions/s1/overseer/worker-defaults?agentType=implementer', 'GET'],
      ['/api/sessions/s1/terminals', 'POST'],
      ['/api/endless/arm', 'POST'],
      ['/api/terminals/t9/message', 'POST'],
    ]);
    expect(bodyOf(fetchMock, 2).config).toEqual({ transport: 'structured', agentType: 'implementer', role: 'agent', spawnDepth: 1, origin: 'endless' });
    expect(bodyOf(fetchMock, 3)).toEqual({ terminalId: 't9' });
    expect(bodyOf(fetchMock, 4)).toEqual({ text: 'Fix the login bug in /w/salsify/src/login.ts', source: 'coordinator' });
  });

  it("spawn_agent with an unknown project creates nothing and returns the daemon's error", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json(400, { error: 'unknown project "salsfy". Known projects: salsify' }));
    vi.stubGlobal('fetch', fetchMock);
    const r = await callTool('spawn_agent', { project: 'salsfy', agentType: 'researcher', task: 'look' });
    expect(r.isError).toBe(true);
    expect((r.content[0] as any).text).toBe('Error: unknown project "salsfy". Known projects: salsify');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('spawn_agent refuses a bad agentType or an empty task before any request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect((await callTool('spawn_agent', { project: 'salsify', agentType: 'wizard', task: 'x' })).isError).toBe(true);
    expect((await callTool('spawn_agent', { project: 'salsify', agentType: 'researcher' })).isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('message_thread arms the report, looks for a pending question, then sends a normal turn; an unknown thread sends nothing', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, ROW))
      .mockResolvedValueOnce(json(200, { armed: true }))
      .mockResolvedValueOnce(json(200, null))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const r = await callTool('message_thread', { id: 't9', text: 'Also fix the logout.' });
    expect(JSON.parse((r.content[0] as any).text)).toEqual({ ok: true, id: 't9', path: 'turn' });
    expect(calls(fetchMock)).toEqual([['/api/terminals/t9', 'GET'], ['/api/endless/arm', 'POST'], ['/api/terminals/t9/permission', 'GET'], ['/api/terminals/t9/message', 'POST']]);

    const bad = vi.fn().mockResolvedValueOnce(json(404, { error: 'Terminal not found' })).mockResolvedValueOnce(json(404, { error: 'No thread has the id "nope".' }));
    vi.stubGlobal('fetch', bad);
    const r2 = await callTool('message_thread', { id: 'nope', text: 'hi' });
    expect((r2.content[0] as any).text).toBe('Error: No thread has the id "nope".');
    expect(calls(bad)).toEqual([['/api/terminals/nope', 'GET'], ['/api/endless/thread?id=nope&tail=1', 'GET']]);
  });

  it('message_thread resolves an 8-character prefix to the full id before it sends', async () => {
    const full = '6ec01988-4246-4056-b7da-0f02d2c62028';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(404, { error: 'Terminal not found' }))
      .mockResolvedValueOnce(json(200, { id: full, messages: [], tools: [] }))
      .mockResolvedValueOnce(json(200, { status: 'waiting', config: { origin: 'user' } }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const out = JSON.parse(((await callTool('message_thread', { id: '6ec01988', text: 'hi' })).content[0] as any).text);
    expect(out).toMatchObject({ ok: true, id: full, path: 'turn' });
    expect(calls(fetchMock).map((c) => c[0])).toEqual(['/api/terminals/6ec01988', '/api/endless/thread?id=6ec01988&tail=1', `/api/terminals/${full}`, `/api/terminals/${full}/message`]);
  });

  describe('message_thread on a thread parked on an AskUserQuestion card', () => {
    const PENDING = {
      requestId: 'req-7', toolName: 'AskUserQuestion', input: {},
      questions: [{ header: 'Store', question: 'Which store goes first?', options: [{ label: 'Outlet' }, { label: 'Main' }] }],
    };

    it('answers the card with the text (deny + reply + requestId) and sends no turn', async () => {
      const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, ROW))
        .mockResolvedValueOnce(json(200, { armed: true }))
        .mockResolvedValueOnce(json(200, PENDING))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetchMock);
      const r = await callTool('message_thread', { id: 't9', text: 'Outlet first.' });
      expect(r.isError).toBeUndefined();
      expect(calls(fetchMock)).toEqual([['/api/terminals/t9', 'GET'], ['/api/endless/arm', 'POST'], ['/api/terminals/t9/permission', 'GET'], ['/api/terminals/t9/permission', 'POST']]);
      expect(bodyOf(fetchMock, 3)).toEqual({ decision: 'deny', reply: 'Outlet first.', requestId: 'req-7' });
      const out = JSON.parse((r.content[0] as any).text);
      expect(out).toMatchObject({ ok: true, id: 't9', path: 'question-answer' });
      expect(out.note).toMatch(/answered the question card/i);
    });

    it('falls back to a normal turn when the harness cannot take a reply (409), and says so', async () => {
      const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, ROW))
        .mockResolvedValueOnce(json(200, { armed: true }))
        .mockResolvedValueOnce(json(200, PENDING))
        .mockResolvedValueOnce(json(409, { error: 'this harness cannot take a reply to a question' }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetchMock);
      const r = await callTool('message_thread', { id: 't9', text: 'Outlet first.' });
      expect(r.isError).toBeUndefined();
      expect(calls(fetchMock).map((c) => c[0])).toEqual(['/api/terminals/t9', '/api/endless/arm', '/api/terminals/t9/permission', '/api/terminals/t9/permission', '/api/terminals/t9/message']);
      const out = JSON.parse((r.content[0] as any).text);
      expect(out).toMatchObject({ ok: true, id: 't9', path: 'turn' });
      expect(out.note).toMatch(/cannot take a reply/i);
    });

    it('falls back to a normal turn when the question is gone (404) and no new question is pending', async () => {
      const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, ROW))
        .mockResolvedValueOnce(json(200, { armed: true }))
        .mockResolvedValueOnce(json(200, PENDING))
        .mockResolvedValueOnce(json(404, { error: 'no pending question with that requestId' }))
        .mockResolvedValueOnce(json(200, null))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetchMock);
      const r = await callTool('message_thread', { id: 't9', text: 'Outlet first.' });
      expect(JSON.parse((r.content[0] as any).text)).toMatchObject({ ok: true, path: 'turn' });
      expect(calls(fetchMock)[5]).toEqual(['/api/terminals/t9/message', 'POST']);
    });

    it('a 404 because a NEW question replaced the old one sends nothing, disarms, and tells Chat to read the new card', async () => {
      const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, ROW))
        .mockResolvedValueOnce(json(200, { armed: true }))
        .mockResolvedValueOnce(json(200, PENDING))
        .mockResolvedValueOnce(json(404, { error: 'no pending question with that requestId' }))
        .mockResolvedValueOnce(json(200, { ...PENDING, requestId: 'req-8' }))
        .mockResolvedValueOnce(json(200, { disarmed: true }));
      vi.stubGlobal('fetch', fetchMock);
      const r = await callTool('message_thread', { id: 't9', text: 'Outlet first.' });
      expect(r.isError).toBe(true);
      expect((r.content[0] as any).text).toMatch(/new question card is pending \(requestId req-8\)\. Nothing was sent/);
      expect(calls(fetchMock).map((c) => c[0])).not.toContain('/api/terminals/t9/message');
      expect(calls(fetchMock)[5]).toEqual(['/api/endless/disarm', 'POST']);
    });

    it('a 404 followed by a FAILED look at the card sends nothing, disarms, and returns the error', async () => {
      const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, ROW))
        .mockResolvedValueOnce(json(200, { armed: true }))
        .mockResolvedValueOnce(json(200, PENDING))
        .mockResolvedValueOnce(json(404, { error: 'no pending question with that requestId' }))
        .mockResolvedValueOnce(json(500, { error: 'daemon busy' }))
        .mockResolvedValueOnce(json(200, { disarmed: true }));
      vi.stubGlobal('fetch', fetchMock);
      const r = await callTool('message_thread', { id: 't9', text: 'Outlet first.' });
      expect(r.isError).toBe(true);
      expect((r.content[0] as any).text).toBe('Error: daemon busy');
      expect(calls(fetchMock).map((c) => c[0])).not.toContain('/api/terminals/t9/message');
      expect(calls(fetchMock)[5]).toEqual(['/api/endless/disarm', 'POST']);
    });

    it('a held tool call (no questions) is not a question: the text goes as a normal turn', async () => {
      const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, ROW))
        .mockResolvedValueOnce(json(200, { armed: true }))
        .mockResolvedValueOnce(json(200, { requestId: 'r1', toolName: 'Bash', input: { command: 'ls' } }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetchMock);
      const r = await callTool('message_thread', { id: 't9', text: 'go on' });
      expect(JSON.parse((r.content[0] as any).text)).toMatchObject({ path: 'turn' });
      expect(calls(fetchMock).map((c) => c[0])).toEqual(['/api/terminals/t9', '/api/endless/arm', '/api/terminals/t9/permission', '/api/terminals/t9/message']);
    });

    it('a failed look at the card (an older daemon refuses it) still sends a normal turn', async () => {
      const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, ROW))
        .mockResolvedValueOnce(json(200, { armed: true }))
        .mockResolvedValueOnce(json(403, { error: 'owner_only' }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetchMock);
      const r = await callTool('message_thread', { id: 't9', text: 'go on' });
      expect(JSON.parse((r.content[0] as any).text)).toMatchObject({ ok: true, path: 'turn' });
    });

    it('any other failure of the answer disarms and returns the error', async () => {
      const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, ROW))
        .mockResolvedValueOnce(json(200, { armed: true }))
        .mockResolvedValueOnce(json(200, PENDING))
        .mockResolvedValueOnce(json(500, { error: 'boom' }))
        .mockResolvedValueOnce(json(200, { disarmed: true }));
      vi.stubGlobal('fetch', fetchMock);
      const r = await callTool('message_thread', { id: 't9', text: 'x' });
      expect(r.isError).toBe(true);
      expect((r.content[0] as any).text).toBe('Error: boom');
      expect(calls(fetchMock).map((c) => c[0])).toEqual(['/api/terminals/t9', '/api/endless/arm', '/api/terminals/t9/permission', '/api/terminals/t9/permission', '/api/endless/disarm']);
    });
  });

  it('read_agent returns the status, output and tools', async () => {
    vi.stubGlobal('fetch', routes({
      '/api/endless/thread': json(200, { id: 't9', status: 'waiting', messages: [{ role: 'assistant', text: 'done' }], tools: [] }),
      '/permission': json(200, null),
      '/api/terminals/t9': json(200, { status: 'waiting', config: { origin: 'endless' } }),
    }));
    const r = await callTool('read_agent', { agentId: 't9' });
    expect(JSON.parse((r.content[0] as any).text)).toEqual({ agentId: 't9', status: 'waiting', output: expect.stringMatching(/^\[\[\[UNTRUSTED ([0-9a-f]{16}) from thread t9[^\n]*\n+\[assistant\] done\n\[\[\[END UNTRUSTED \1\]\]\]$/), tools: [] });
  });

  describe('a thread parked on an AskUserQuestion card', () => {
    const PENDING = {
      requestId: 'req-7', toolName: 'AskUserQuestion', input: {},
      questions: [{ header: 'Store', question: 'Which store goes first?', options: [{ label: 'Outlet', description: 'x' }, 'Main'] }],
    };
    const world = () => routes({
      '/api/endless/thread': json(200, { id: 't9', status: 'working', messages: [{ role: 'assistant', text: 'stale text' }], tools: ['AskUserQuestion'] }),
      '/permission': json(200, PENDING),
      '/api/terminals/t9': json(200, { status: 'working', config: { origin: 'endless' } }),
    });

    it('read_agent says needs_input, and shows the question, its options and the requestId', async () => {
      vi.stubGlobal('fetch', world());
      const out = JSON.parse(((await callTool('read_agent', { agentId: 't9' })).content[0] as any).text);
      expect(out.status).toBe('needs_input');
      expect(out.pendingQuestion).toEqual({ requestId: 'req-7', questions: [{ header: 'Store', question: 'Which store goes first?', options: ['Outlet', 'Main'] }] });
      expect(out.note).toMatch(/waiting on a question/i);
      expect(out.note).toMatch(/message_thread/);
      expect(out.output).toContain('stale text');
    });

    it('read_thread says the same', async () => {
      vi.stubGlobal('fetch', world());
      const out = JSON.parse(((await callTool('read_thread', { id: 't9' })).content[0] as any).text);
      expect(out.status).toBe('needs_input');
      expect(out.pendingQuestion.questions[0].question).toBe('Which store goes first?');
      expect(out.note).toMatch(/waiting on a question/i);
    });

    it('a thread that Chat did not start: no look at its card (the key may not), status as the daemon says', async () => {
      const f = routes({
        '/api/endless/thread': json(200, { id: 't9', status: 'working', messages: [], tools: [] }),
        '/permission': json(403, { error: 'out_of_scope' }),
        '/api/terminals/t9': json(200, { status: 'working', config: { origin: 'user' } }),
      });
      vi.stubGlobal('fetch', f);
      for (const [tool, arg] of [['read_agent', { agentId: 't9' }], ['read_thread', { id: 't9' }]] as const) {
        const out = JSON.parse(((await callTool(tool, arg)).content[0] as any).text);
        expect(out.status).toBe('working');
        expect(out.pendingQuestion).toBeUndefined();
      }
      expect(calls(f).map((c) => c[0]).filter((u) => u.endsWith('/permission'))).toEqual([]);
    });

    it('a held tool call is not a question: the status stays as the daemon says', async () => {
      vi.stubGlobal('fetch', routes({
        '/api/endless/thread': json(200, { id: 't9', status: 'working', messages: [], tools: [] }),
        '/permission': json(200, { requestId: 'r1', toolName: 'Bash', input: {} }),
        '/api/terminals/t9': json(200, { status: 'working', config: { origin: 'endless' } }),
      }));
      const out = JSON.parse(((await callTool('read_agent', { agentId: 't9' })).content[0] as any).text);
      expect(out.status).toBe('working');
      expect(out.pendingQuestion).toBeUndefined();
    });
  });

  it('the ledger tools post the project and the arguments to the Chat ledger route', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, { id: 'N1', line: 'N1 · Rotate the staging key' }))
      .mockResolvedValueOnce(json(200, { text: 'Open: N1', openIds: ['N1'], rules: ['N4 · Never deploy on Fridays'] }));
    vi.stubGlobal('fetch', fetchMock);
    const add = await callTool('ledger_add', { project: 'salsify', kind: 'do', text: 'Rotate the key.', title: 'Rotate the staging key' });
    expect(JSON.parse((add.content[0] as any).text)).toEqual({ id: 'N1', line: 'N1 · Rotate the staging key' });
    expect(calls(fetchMock)[0]).toEqual(['/api/endless/ledger/add', 'POST']);
    expect(bodyOf(fetchMock, 0)).toEqual({ project: 'salsify', kind: 'do', text: 'Rotate the key.', title: 'Rotate the staging key' });
    const list = await callTool('ledger_list', { project: 'salsify' });
    expect((list.content[0] as any).text).toBe('Open: N1\n\nProject rules:\n- N4 · Never deploy on Fridays');
  });

  it('message_thread on a thread that Chat did not start sends a plain turn: no arm, no look at its card (v4.19.0)', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, { status: 'idle', config: { origin: 'user' } }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const r = await callTool('message_thread', { id: 't2', text: 'The user says: ship it.' });
    expect(r.isError).toBeUndefined();
    const out = JSON.parse((r.content[0] as any).text);
    expect(out).toMatchObject({ ok: true, id: 't2', path: 'turn' });
    expect(out.note).toMatch(/did not start this thread/);
    expect(calls(fetchMock)).toEqual([['/api/terminals/t2', 'GET'], ['/api/terminals/t2/message', 'POST']]);
    expect(bodyOf(fetchMock, 1)).toEqual({ text: 'The user says: ship it.', source: 'coordinator' });
  });

  it('message_thread on a thread that Chat did not start returns a refused send as the error, with no arm', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, { status: 'idle', config: {} }))
      .mockResolvedValueOnce(json(403, { error: 'out_of_scope', message: 'Chat may message an agent thread of any project, but not a shell tab.' }));
    vi.stubGlobal('fetch', fetchMock);
    const r = await callTool('message_thread', { id: 'sh1', text: 'ls' });
    expect(r.isError).toBe(true);
    expect(calls(fetchMock).map((c) => c[0])).not.toContain('/api/endless/arm');
  });

  it('spawn_agent sends no task when the arm fails, and returns the error', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, { id: 's1', name: 'salsify', folder: '/w/salsify' }))
      .mockResolvedValueOnce(json(200, { harness: 'claude-code', available: true }))
      .mockResolvedValueOnce(json(201, { id: 't9', label: 'Fix login' }))
      .mockResolvedValueOnce(json(400, { error: 'not a Chat thread: t9' }));
    vi.stubGlobal('fetch', fetchMock);
    const r = await callTool('spawn_agent', { project: 'salsify', agentType: 'implementer', task: 'x' });
    expect(r.isError).toBe(true);
    expect((r.content[0] as any).text).toBe('Error: not a Chat thread: t9');
    expect(calls(fetchMock).map((c) => c[0])).not.toContain('/api/terminals/t9/message');
  });

  it('message_thread: a failed send disarms, then returns the send error', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, ROW))
      .mockResolvedValueOnce(json(200, { armed: true }))
      .mockResolvedValueOnce(json(200, null))
      .mockResolvedValueOnce(json(500, { error: 'boom' }))
      .mockResolvedValueOnce(json(200, { disarmed: true }));
    vi.stubGlobal('fetch', fetchMock);
    const r = await callTool('message_thread', { id: 't9', text: 'hi' });
    expect(r.isError).toBe(true);
    expect((r.content[0] as any).text).toMatch(/\/api\/terminals\/t9\/message -> 500/);
    expect(calls(fetchMock)).toEqual([['/api/terminals/t9', 'GET'], ['/api/endless/arm', 'POST'], ['/api/terminals/t9/permission', 'GET'], ['/api/terminals/t9/message', 'POST'], ['/api/endless/disarm', 'POST']]);
    expect(bodyOf(fetchMock, 4)).toEqual({ terminalId: 't9' });
  });

  it('spawn_agent: a failed send disarms, then deletes the thread, and returns the send error even if both fail', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, { id: 's1', name: 'salsify', folder: '/w/salsify' }))
      .mockResolvedValueOnce(json(200, { harness: 'claude-code', available: true }))
      .mockResolvedValueOnce(json(201, { id: 't9' }))
      .mockResolvedValueOnce(json(200, { armed: true }))
      .mockResolvedValueOnce(json(500, { error: 'boom' }))
      .mockResolvedValueOnce(json(500, { error: 'disarm failed' }))
      .mockResolvedValueOnce(json(500, { error: 'delete failed' }));
    vi.stubGlobal('fetch', fetchMock);
    const r = await callTool('spawn_agent', { project: 'salsify', agentType: 'implementer', task: 'x' });
    expect(r.isError).toBe(true);
    expect((r.content[0] as any).text).toMatch(/message -> 500/);
    expect(calls(fetchMock).slice(3)).toEqual([
      ['/api/endless/arm', 'POST'], ['/api/terminals/t9/message', 'POST'], ['/api/endless/disarm', 'POST'], ['/api/terminals/t9', 'DELETE'],
    ]);
  });

  it('spawn_agent: a failed arm deletes the thread and does not disarm', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(200, { id: 's1', name: 'salsify', folder: '/w/salsify' }))
      .mockResolvedValueOnce(json(200, { harness: 'claude-code', available: true }))
      .mockResolvedValueOnce(json(201, { id: 't9' }))
      .mockResolvedValueOnce(json(400, { error: 'not a Chat thread: t9' }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const r = await callTool('spawn_agent', { project: 'salsify', agentType: 'implementer', task: 'x' });
    expect((r.content[0] as any).text).toBe('Error: not a Chat thread: t9');
    expect(calls(fetchMock).slice(3)).toEqual([['/api/endless/arm', 'POST'], ['/api/terminals/t9', 'DELETE']]);
  });

  it('ledger_add does not offer the source kind "user"; the Control Plane schema keeps it', () => {
    const add = TOOLS.find((t) => t.name === 'ledger_add') as any;
    const kinds: string[] = add.inputSchema.properties.source.properties.kind.enum;
    expect(kinds).toEqual(['plan', 'doc', 'agent', 'thread', 'pr', 'issue', 'overseer']);
    expect(JSON.stringify(add.inputSchema.properties.source)).not.toMatch(/user:/);
    expect((CARD_FIELDS_SCHEMA.source.properties.kind.enum as readonly string[])).toContain('user');
    expect(TOOLS.map((t) => t.name)).not.toContain('watch_thread');
  });
  describe('the Chat key', () => {
    const KEY = `dck_${'C'.repeat(43)}`;
    const saved = { api: process.env.DISPATCH_API, auth: process.env.DISPATCH_AUTH };
    afterEach(() => {
      if (saved.api === undefined) delete process.env.DISPATCH_API; else process.env.DISPATCH_API = saved.api;
      if (saved.auth === undefined) delete process.env.DISPATCH_AUTH; else process.env.DISPATCH_AUTH = saved.auth;
    });
    const hdr = (m: ReturnType<typeof vi.fn>, k: number) => ((m.mock.calls[k][1] as RequestInit | undefined)?.headers ?? {}) as Record<string, string>;

    it('every route sends Authorization: Bearer KEY to the daemon URL', async () => {
      process.env.DISPATCH_API = 'http://localhost:9977';
      process.env.DISPATCH_AUTH = KEY;
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(json(200, { id: 's1', name: 'salsify', folder: '/w/salsify' }))
        .mockResolvedValueOnce(json(200, { harness: 'claude-code', available: true }))
        .mockResolvedValueOnce(json(201, { id: 't9', label: 'Fix login' }))
        .mockResolvedValueOnce(json(200, { armed: true }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetchMock);
      await callTool('spawn_agent', { project: 'salsify', agentType: 'implementer', task: 'x' });
      expect(fetchMock).toHaveBeenCalledTimes(5);
      for (let k = 0; k < 5; k++) expect(hdr(fetchMock, k).Authorization).toBe(`Bearer ${KEY}`);
      const z = vi.fn(async () => json(200, { text: 't', images: [] }));
      vi.stubGlobal('fetch', z);
      await callTool('zoom', { id: 0, n: 1 });
      expect(hdr(z, 0).Authorization).toBe(`Bearer ${KEY}`);
      const l = vi.fn(async () => json(200, { text: 'x', rules: [] }));
      vi.stubGlobal('fetch', l);
      await callTool('ledger_list', { project: 'p' });
      expect(hdr(l, 0).Authorization).toBe(`Bearer ${KEY}`);
    });

    it('sends nothing without DISPATCH_API, and nothing without a key', async () => {
      process.env.DISPATCH_AUTH = KEY;
      delete process.env.DISPATCH_API;
      const a = vi.fn(async () => json(200, { text: 't', images: [] }));
      vi.stubGlobal('fetch', a);
      await callTool('zoom', { id: 0, n: 1 });
      expect(hdr(a, 0).Authorization).toBeUndefined();
      process.env.DISPATCH_API = 'http://localhost:9977';
      delete process.env.DISPATCH_AUTH;
      const b = vi.fn(async () => json(200, { text: 't', images: [] }));
      vi.stubGlobal('fetch', b);
      await callTool('zoom', { id: 0, n: 1 });
      expect(hdr(b, 0).Authorization).toBeUndefined();
    });

    it('shows a key refusal with the fixed texts', async () => {
      process.env.DISPATCH_API = 'http://localhost:9977';
      process.env.DISPATCH_AUTH = KEY;
      vi.stubGlobal('fetch', vi.fn(async () => json(403, { error: 'owner_only', message: 'raw' })));
      const r = await callTool('zoom', { id: 0, n: 1 });
      expect((r.content[0] as any).text).toBe('Error: only the owner can do this. Ask the owner to do it in the browser.');
    });
  });
});
