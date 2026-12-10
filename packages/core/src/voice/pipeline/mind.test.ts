import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { ClaudeMind, mindArgs, MIND_MODEL, type MindEvent } from './mind.js';

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = 0;
  written: any[] = [];
  constructor() { super(); this.stdin.on('data', (d) => { for (const l of String(d).split('\n')) if (l.trim()) this.written.push(JSON.parse(l)); }); }
  kill() { this.killed += 1; this.emit('exit', 0); return true; }
  out(o: unknown) { this.stdout.write(JSON.stringify(o) + '\n'); }
}
const tick = () => new Promise((r) => setTimeout(r, 5));

function make() {
  const children: { args: string[]; child: FakeChild }[] = [];
  const mind = new ClaudeMind({
    spawn: (args) => { const child = new FakeChild(); children.push({ args, child }); return child as any; },
    instructions: 'You are a voice.',
    tools: [{ type: 'function', name: 'thread_status', description: 'Read the thread.', parameters: { type: 'object', properties: {}, required: [] } }],
  });
  const got: MindEvent[] = [];
  mind.on((e) => got.push(e));
  mind.start();
  return { mind, got, c: () => children[children.length - 1].child, children };
}

describe('the mind: a warm Claude Code process (Haiku 5.5) with the voice tools in process', () => {
  it('runs Haiku 5.5 with no built-in tool, no user settings, and only the in-process voice server', () => {
    const a = mindArgs('prompt');
    expect(a).toEqual(expect.arrayContaining(['--model', MIND_MODEL, '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--include-partial-messages', '--system-prompt', 'prompt']));
    expect(MIND_MODEL).toBe('claude-haiku-5-5');
    expect(JSON.parse(a[a.indexOf('--mcp-config') + 1])).toEqual({ mcpServers: { voice: { type: 'sdk', name: 'voice' } } });
  });

  it('initializes the in-process server, and lists the session tools', async () => {
    const { c } = make();
    await tick();
    expect(c().written[0]).toMatchObject({ type: 'control_request', request: { subtype: 'initialize', sdkMcpServers: ['voice'] } });
    c().out({ type: 'control_request', request_id: 'r1', request: { subtype: 'mcp_message', server_name: 'voice', message: { jsonrpc: '2.0', id: 1, method: 'tools/list' } } });
    await tick();
    const resp = c().written.find((w) => w.type === 'control_response' && w.response.request_id === 'r1');
    expect(resp.response.response.mcp_response.result.tools).toEqual([{ name: 'thread_status', description: 'Read the thread.', inputSchema: { type: 'object', properties: {}, required: [] } }]);
  });

  it('streams text, asks for a tool call, takes the result, and ends the turn with usage', async () => {
    const { mind, got, c } = make();
    await tick();
    c().out({ type: 'control_response', response: { subtype: 'success', request_id: 'init' } });
    mind.send('what are you doing');
    await tick();
    expect(c().written.slice(-1)[0]).toEqual({ type: 'user', message: { role: 'user', content: 'what are you doing' } });
    expect(mind.busy).toBe(true);
    c().out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Let me ' } } });
    c().out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'check.' } } });
    c().out({ type: 'control_request', request_id: 'p1', request: { subtype: 'can_use_tool', tool_name: 'mcp__voice__thread_status', input: {} } });
    c().out({ type: 'control_request', request_id: 'm2', request: { subtype: 'mcp_message', server_name: 'voice', message: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'thread_status', arguments: { a: 1 } } } } });
    await tick();
    expect(c().written.find((w) => w.response?.request_id === 'p1').response.response).toEqual({ behavior: 'allow', updatedInput: {} });
    expect(got.filter((e) => e.type === 'tool')).toEqual([{ type: 'tool', id: 'm2', name: 'thread_status', args: { a: 1 } }]);
    mind.answerTool('m2', { state: 'works now' });
    await tick();
    const r = c().written.find((w) => w.response?.request_id === 'm2').response.response.mcp_response;
    expect(r).toEqual({ jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: '{"state":"works now"}' }] } });
    c().out({ type: 'result', subtype: 'success', usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 } });
    await tick();
    expect(got.filter((e) => e.type === 'text').map((e: any) => e.delta).join('')).toBe('Let me check.');
    expect(got.slice(-1)[0]).toEqual({ type: 'turn_end', text: 'Let me check.', usage: { input: 10, cachedInput: 90, output: 5 } });
    expect(mind.busy).toBe(false);
  });

  it('refuses any tool that is not a voice tool', async () => {
    const { c } = make();
    c().out({ type: 'control_request', request_id: 'p2', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf /' } } });
    await tick();
    expect(c().written.find((w) => w.response?.request_id === 'p2').response.response).toMatchObject({ behavior: 'deny' });
  });

  it('interrupt asks the process to stop its turn; a subagent text is not spoken', async () => {
    const { mind, got, c } = make();
    mind.send('x');
    c().out({ type: 'stream_event', parent_tool_use_id: 'agent1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'inner' } } });
    await tick();
    expect(got.some((e) => e.type === 'text')).toBe(false);
    mind.interrupt();
    await tick();
    expect(c().written.slice(-1)[0]).toMatchObject({ type: 'control_request', request: { subtype: 'interrupt' } });
  });

  it('restart (a retarget) starts a new process with the new prompt and tools; stop kills it', async () => {
    const { mind, children } = make();
    mind.restart('new prompt', []);
    expect(children).toHaveLength(2);
    expect(children[0].child.killed).toBe(1);
    expect(children[1].args).toContain('new prompt');
    mind.stop();
    expect(children[1].child.killed).toBe(1);
  });

  it('an exit while a turn runs ends the turn as an error', async () => {
    const { mind, got, c } = make();
    mind.send('x');
    c().emit('exit', 1);
    await tick();
    expect(got.some((e) => e.type === 'error')).toBe(true);
    expect(mind.busy).toBe(false);
  });
});
