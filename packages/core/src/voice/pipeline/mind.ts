/**
 * Voice pipeline (4.18.0): the MIND of a pipeline provider. A warm Claude Code process on the
 * owner's own Claude login, model Haiku 5.5 (DV-9: the fast front; a warm process gave its first
 * text in 0.27 to 0.53 s), driven over stream-json.
 *
 * The voice tools are served IN PROCESS: the CLI gets one "sdk" MCP server named `voice`, and every
 * tools/list and tools/call comes to the daemon over the control channel (measured on Claude Code
 * 2.1.333, 2026-11-30). So the mind calls exactly the tools of the session (the engine's card tools
 * and lookups), and the engine runs them through its one policy table. The CLI has no built-in tool
 * (`--tools ""`), loads no user settings, hooks or plugins (`--setting-sources ""`), and its
 * permission requests allow only `mcp__voice__*`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { VoiceTool } from '../types.js';

export const MIND_MODEL = 'claude-haiku-5-5';
const VOICE_SERVER = 'voice';
const PREFIX = `mcp__${VOICE_SERVER}__`;

export type MindEvent =
  | { type: 'ready' }
  | { type: 'text'; delta: string }
  | { type: 'tool'; id: string; name: string; args: Record<string, unknown> }
  | { type: 'turn_end'; text: string; usage: { input: number; cachedInput: number; output: number } }
  | { type: 'error'; message: string };

export type ChildLike = Pick<ChildProcess, 'stdin' | 'stdout' | 'stderr' | 'kill' | 'on'>;

export function mindArgs(instructions: string): string[] {
  return [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--model', MIND_MODEL,
    '--tools', '',
    '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: { [VOICE_SERVER]: { type: 'sdk', name: VOICE_SERVER } } }),
    '--permission-prompt-tool', 'stdio',
    '--setting-sources', '',
    '--disable-slash-commands',
    '--system-prompt', instructions,
  ];
}

export interface MindOptions {
  /** Start `claude` with these arguments, on the owner's login (daemon wiring). */
  spawn: (args: string[]) => ChildLike;
  instructions: string;
  tools: VoiceTool[];
}

export class ClaudeMind {
  private child: ChildLike | null = null;
  private listeners: ((e: MindEvent) => void)[] = [];
  private buf = '';
  private text = '';
  private running = false;
  private stopped = false;
  private n = 0;
  /** Tool calls that wait for the engine: control request id -> JSON-RPC id. */
  private pendingTools = new Map<string, string | number>();
  private instructions: string;
  private tools: VoiceTool[];

  constructor(private readonly o: MindOptions) {
    this.instructions = o.instructions;
    this.tools = o.tools;
  }

  get busy(): boolean { return this.running; }

  on(l: (e: MindEvent) => void): void { this.listeners.push(l); }
  private emit(e: MindEvent): void { for (const l of this.listeners) { try { l(e); } catch { /* a listener's error is its own */ } } }

  private write(o: unknown): void {
    try { this.child?.stdin?.write(`${JSON.stringify(o)}\n`); } catch { /* the process is gone: its exit handler reports it */ }
  }

  start(): void {
    if (this.stopped) return;
    const child = this.o.spawn(mindArgs(this.instructions));
    this.child = child;
    this.buf = '';
    child.stdout?.on('data', (d: Buffer | string) => { if (this.child === child) this.read(String(d)); });
    child.stderr?.on('data', () => { /* the CLI's notices are not for the voice */ });
    child.on('exit', () => {
      if (this.child !== child) return;
      this.child = null;
      if (this.running) {
        this.running = false;
        this.pendingTools.clear();
        this.emit({ type: 'error', message: 'The voice mind stopped.' });
        this.emit({ type: 'turn_end', text: this.text, usage: { input: 0, cachedInput: 0, output: 0 } });
      }
    });
    this.write({ type: 'control_request', request_id: `init-${++this.n}`, request: { subtype: 'initialize', sdkMcpServers: [VOICE_SERVER] } });
  }

  /** One message for the mind: the owner's words, or a message of the engine. */
  send(text: string): void {
    if (!this.child) this.start();
    this.running = true;
    this.text = '';
    this.write({ type: 'user', message: { role: 'user', content: text } });
  }

  answerTool(id: string, output: unknown): void {
    const rpcId = this.pendingTools.get(id);
    if (rpcId === undefined) return;
    this.pendingTools.delete(id);
    this.reply(id, { mcp_response: { jsonrpc: '2.0', id: rpcId, result: { content: [{ type: 'text', text: JSON.stringify(output) }] } } });
  }

  interrupt(): void {
    if (!this.running) return;
    this.write({ type: 'control_request', request_id: `int-${++this.n}`, request: { subtype: 'interrupt' } });
  }

  /** A retarget: a new prompt and new tools. The process starts again (its talk is about the old target). */
  restart(instructions: string, tools: VoiceTool[]): void {
    this.instructions = instructions;
    this.tools = tools;
    this.kill();
    this.running = false;
    this.pendingTools.clear();
    this.start();
  }

  stop(): void {
    this.stopped = true;
    this.kill();
  }

  private kill(): void {
    const c = this.child;
    this.child = null;
    try { c?.kill(); } catch { /* gone */ }
  }

  private reply(requestId: string, response: unknown): void {
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  }

  private read(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (!line.trim()) continue;
      let e: any;
      try { e = JSON.parse(line); } catch { continue; }
      this.handle(e);
    }
  }

  private handle(e: any): void {
    if (e?.type === 'control_request') {
      const r = e.request ?? {};
      const id = String(e.request_id);
      if (r.subtype === 'can_use_tool') {
        const name = String(r.tool_name ?? '');
        this.reply(id, name.startsWith(PREFIX) ? { behavior: 'allow', updatedInput: r.input ?? {} } : { behavior: 'deny', message: 'The voice may only use its own tools.' });
        return;
      }
      if (r.subtype === 'mcp_message' && r.server_name === VOICE_SERVER) {
        const m = r.message ?? {};
        if (m.method === 'tools/call') {
          this.pendingTools.set(id, m.id);
          const args = m.params?.arguments && typeof m.params.arguments === 'object' ? m.params.arguments : {};
          this.emit({ type: 'tool', id, name: String(m.params?.name ?? ''), args });
          return;
        }
        let result: unknown = {};
        if (m.method === 'initialize') result = { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: VOICE_SERVER, version: '1' } };
        else if (m.method === 'tools/list') result = { tools: this.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters })) };
        this.reply(id, { mcp_response: m.id === undefined ? { jsonrpc: '2.0', result: {} } : { jsonrpc: '2.0', id: m.id, result } });
        return;
      }
      this.reply(id, {});
      return;
    }
    if (e?.type === 'control_response') {
      if (String(e.response?.request_id ?? '').startsWith('init-')) this.emit({ type: 'ready' });
      return;
    }
    if (e?.type === 'stream_event') {
      if (e.parent_tool_use_id) return;
      const ev = e.event;
      if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
        this.text += ev.delta.text;
        this.emit({ type: 'text', delta: ev.delta.text });
      }
      return;
    }
    if (e?.type === 'result' && !e.parent_tool_use_id) {
      this.running = false;
      this.pendingTools.clear();
      if (e.is_error) this.emit({ type: 'error', message: 'The voice mind could not answer (its login or its limit).' });
      const u = e.usage ?? {};
      this.emit({ type: 'turn_end', text: this.text, usage: { input: u.input_tokens ?? 0, cachedInput: u.cache_read_input_tokens ?? 0, output: u.output_tokens ?? 0 } });
      this.text = '';
    }
  }
}

/** The real spawn of the mind: `claude` with the owner's login env (daemon wiring). */
export function mindSpawner(o: { cwd: string; env: () => Record<string, string>; command?: string }): (args: string[]) => ChildLike {
  return (args) => {
    const opts = { command: o.command ?? 'claude', cwd: o.cwd };
    return spawn(opts.command, args, { cwd: opts.cwd, env: o.env(), stdio: ['pipe', 'pipe', 'pipe'] });
  };
}
