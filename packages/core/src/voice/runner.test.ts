import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { VoiceToolRunner, resultText, runnerClaudeArgs, MAX_RESULT } from './runner.js';

/** A stand-in for the Claude manager: mcp_status, mcp_call, and a model request to the stub on the first message. */
function fakeManager(opts: { pendingPolls?: number; call?: (req: any) => any } = {}) {
  const m: any = new EventEmitter();
  let env: Record<string, string> = {};
  let polls = 0;
  const alive = new Set<string>();
  m.spawned = [] as any[];
  m.calls = [] as any[];
  m.spawn = (id: string, o: any) => { alive.add(id); env = o.env; m.spawned.push(o); return 1; };
  m.isAlive = (id: string) => alive.has(id);
  m.kill = (id: string) => { alive.delete(id); };
  m.sendMessage = () => {
    void fetch(`${env.ANTHROPIC_BASE_URL}/v1/messages?beta=true`, { method: 'POST', body: JSON.stringify({ tools: [{ name: 'mcp__google__gmail_search', description: 'Search', input_schema: {} }] }) });
  };
  m.controlRequest = vi.fn(async (_id: string, req: any) => {
    if (req.subtype === 'mcp_status') {
      polls++;
      return { mcpServers: [{ name: 'google', status: polls <= (opts.pendingPolls ?? 0) ? 'pending' : 'connected', tools: [{ name: 'gmail_search', annotations: {} }] }] };
    }
    m.calls.push(req);
    return opts.call ? opts.call(req) : { content: [{ type: 'text', text: 'two emails' }] };
  });
  return m;
}

describe('the voice tool runner', () => {
  it('runs with no login, no built-in tool and no model address but its own stub', async () => {
    const m = fakeManager();
    const r = new VoiceToolRunner({ manager: m, workDir: '/tmp', mcpConfigPath: () => '/tmp/x.json', capture: false });
    await r.ready();
    const o = m.spawned[0];
    expect(o.args).toEqual(expect.arrayContaining(['--tools', '', '--mcp-config', '/tmp/x.json', '--disable-slash-commands']));
    expect(o.env.ANTHROPIC_API_KEY).toBe('dispatch-voice-tools-no-model');
    expect(o.env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(o.toolPolicy('mcp__google__gmail_search', {})).toMatchObject({ allow: false });
    expect(runnerClaudeArgs({ mcpConfigPath: 'p' })).not.toContain('--strict-mcp-config');
    r.stop();
  });

  it('asks for its env with its own process id, so its key names this process', async () => {
    const m = fakeManager();
    const env = vi.fn(() => ({ DISPATCH_AUTH: 'x' }));
    const r = new VoiceToolRunner({ manager: m, workDir: '/tmp', mcpConfigPath: () => '/tmp/x.json', capture: false, env });
    await r.ready();
    expect(env).toHaveBeenCalledWith(r.id);
    r.stop();
  });

  it('waits for pending servers, then captures the catalog from the stub', async () => {
    const m = fakeManager({ pendingPolls: 2 });
    const onCatalog = vi.fn();
    const r = new VoiceToolRunner({ manager: m, workDir: '/tmp', mcpConfigPath: () => 'p', onCatalog });
    await r.ready();
    expect(m.controlRequest.mock.calls.filter((c: any[]) => c[1].subtype === 'mcp_status').length).toBe(3);
    expect(onCatalog).toHaveBeenCalledTimes(1);
    expect(onCatalog.mock.calls[0][0][0].name).toBe('mcp__google__gmail_search');
    expect(onCatalog.mock.calls[0][1][0].name).toBe('google');
    r.stop();
  });

  it('calls one tool by mcp_call and gives its text', async () => {
    const m = fakeManager();
    const r = new VoiceToolRunner({ manager: m, workDir: '/tmp', mcpConfigPath: () => 'p', capture: false });
    const out = await r.call('mcp__google__gmail_search', { query: 'from:jeff' });
    expect(m.calls[0]).toEqual({ subtype: 'mcp_call', tool: 'mcp__google__gmail_search', arguments: { query: 'from:jeff' } });
    expect(out).toEqual({ ok: true, text: 'two emails' });
    r.stop();
    expect(await r.call('mcp__google__gmail_search', {})).toMatchObject({ ok: false });
  });

  it('reports a failed tool and a refused call without throwing', async () => {
    const m = fakeManager({ call: () => { throw new Error('no such tool'); } });
    const r = new VoiceToolRunner({ manager: m, workDir: '/tmp', mcpConfigPath: () => 'p', capture: false });
    expect(await r.call('mcp__x__get', {})).toEqual({ ok: false, text: 'no such tool' });
    r.stop();
  });

  it('cuts a long result and hides keys', () => {
    expect(resultText({ content: [{ type: 'text', text: 'x'.repeat(MAX_RESULT + 50) }] })).toMatch(/\[cut: the result was \d+ characters\]$/);
    expect(resultText({ content: [{ type: 'text', text: 'key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' }] })).not.toContain('abcdefghijklmnop');
    expect(resultText({ structuredContent: { a: 1 } })).toBe('{"a":1}');
    expect(resultText({ isError: true, content: [{ type: 'text', text: 'denied' }] })).toBe('denied');
  });
});
