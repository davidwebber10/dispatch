/**
 * Voice tools (4.17.0): the tool runner. One warm `claude -p` process per voice session that holds
 * the owner's MCP servers open, so a voice lookup is one MCP call and no model turn.
 *
 *   voice model -> tool call -> session.ts -> voiceMayCall? -> runner.call -> `mcp_call` -> the MCP server
 *
 * Measured 2026-11-30 (Claude Code 2.1.332): a warm `mcp_call` takes 15 to 255 ms (median), and the
 * servers are up 2 to 12 s after the spawn. A model turn per call would add about 1.5 s and cost
 * about $0.30 for the first call (the 370 tool schemas go into its prompt).
 *
 * Why this process cannot change anything by itself:
 *  1. It never runs a model. The daemon sends it no message but the one catalog request below, and
 *     that request goes to a stub on the loopback address, which answers 400.
 *  2. It has no login: its key is a dummy (`ANTHROPIC_API_KEY`), and the model address is the stub.
 *  3. It has no built-in tool (`--tools ""`), no hooks, no slash commands, and its tool policy refuses
 *     every permission request.
 *  4. `mcp_call` runs only the tool that the daemon names, and the daemon names only a tool that
 *     voiceMayCall allows (session.ts checks before each call).
 *  5. Its Dispatch key (for the memory server) is a summarizer key: every write route refuses it.
 *
 * It gets the owner's own MCP servers (~/.claude.json, plugins) and the Dispatch memory server and
 * integrations (`mcpConfigPath`), without Doppler.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { IStructuredManager } from '../structured/manager.js';
import { COMPACTION_ENV, FIXED_CONTEXT_SETTINGS, fixedContextArgs } from '../endless/claude-args.js';
import { redactKeys } from '../auth/redact-keys.js';

export const RUNNER_READY_MS = 20_000;
export const CALL_TIMEOUT_MS = 25_000;
const POLL_MS = 400;
/** The most characters of one tool result that go to the voice model. */
export const MAX_RESULT = 6000;

export function runnerClaudeArgs(o: { mcpConfigPath: string }): string[] {
  return [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--permission-mode', 'default',
    '--permission-prompt-tool', 'stdio',
    '--model', 'haiku',
    '--mcp-config', o.mcpConfigPath,
    '--settings', FIXED_CONTEXT_SETTINGS,
    '--disable-slash-commands',
    '--tools', '',
    ...fixedContextArgs(),
  ];
}

export interface RunnerOptions {
  manager: IStructuredManager;
  workDir: string;
  /** The Dispatch memory server and integrations, without Doppler. */
  mcpConfigPath: () => string;
  /** Extra env (the summarizer key for the memory server), for the process with this id. */
  env?: (process: string) => Record<string, string>;
  command?: string;
  commandArgs?: string[];
  readyMs?: number;
  callTimeoutMs?: number;
  /** Capture the catalog (descriptions and inputs). False: the caller has a fresh one. */
  capture?: boolean;
  onCatalog?: (captured: unknown[], status: unknown[]) => void;
}

export interface CallResult { ok: boolean; text: string }

/**
 * Common shapes of keys and tokens, removed from a tool result before it goes to the voice provider:
 * a tool result is data from another system, and a key in it must not leave this Mac.
 */
const SECRET_SHAPES: RegExp[] = [
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{20,}/gi,
  /\bdp\.(?:st|ct|sa|pt)\.[A-Za-z0-9_.-]{20,}/g,
];
export function redactSecrets(text: string): string {
  let out = redactKeys(text);
  for (const re of SECRET_SHAPES) out = out.replace(re, '[secret removed]');
  return out;
}

let n = 0;

/** The text of an MCP tool result: its text blocks, or its structured content. Cut at MAX_RESULT, keys redacted. */
export function resultText(r: any): string {
  let text = '';
  if (Array.isArray(r?.content)) text = r.content.map((b: any) => (b?.type === 'text' ? String(b.text ?? '') : b?.type === 'image' ? '[an image]' : '')).filter(Boolean).join('\n');
  if (!text && r?.structuredContent !== undefined) { try { text = JSON.stringify(r.structuredContent); } catch { /* not JSON */ } }
  text = redactSecrets(text.trim());
  return text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT)}\n[cut: the result was ${text.length} characters]` : text;
}

export class VoiceToolRunner {
  readonly id = `voice-tools-${++n}-${Date.now()}`;
  private readyP: Promise<void> | null = null;
  private stopped = false;
  private stub: http.Server | null = null;
  /** The newest mcp_status servers. */
  servers: unknown[] = [];

  constructor(private readonly o: RunnerOptions) {}

  /** Spawn the process and wait in the background until its servers are up. Never throws. */
  start(): void {
    if (this.readyP) return;
    this.readyP = this.boot().catch((err) => { console.warn(`[voice] the tool runner did not start: ${err instanceof Error ? err.message : err}`); });
  }

  private async boot(): Promise<void> {
    const { manager } = this.o;
    if (!manager.controlRequest) throw new Error('this manager has no control requests');
    let captured: unknown[] | null = null;
    let gotCatalog: () => void = () => {};
    const catalogIn = new Promise<void>((r) => { gotCatalog = r; });
    // The model address of this process: a stub that keeps the tool list of a request and answers 400.
    const stub = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { if (body.length < 8_000_000) body += d; });
      req.on('end', () => {
        if (req.url?.startsWith('/v1/messages') && !req.url.includes('count_tokens')) {
          try { const t = JSON.parse(body)?.tools; if (Array.isArray(t) && t.length > (captured?.length ?? 0)) { captured = t; gotCatalog(); } } catch { /* not a request with tools */ }
        }
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Dispatch voice tools: no model runs here.' } }));
      });
    });
    this.stub = stub;
    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', () => resolve()));
    const port = (stub.address() as AddressInfo).port;
    manager.spawn(this.id, {
      command: this.o.command ?? 'claude',
      args: [...(this.o.commandArgs ?? []), ...runnerClaudeArgs({ mcpConfigPath: this.o.mcpConfigPath() })],
      workDir: this.o.workDir,
      env: { ...COMPACTION_ENV, ...(this.o.env?.(this.id) ?? {}), ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: 'dispatch-voice-tools-no-model' },
      toolPolicy: () => ({ allow: false, message: 'No tool runs here by a model.' }),
    });
    // Up: no server is still pending (or the time is over: what is up is used).
    const until = Date.now() + (this.o.readyMs ?? RUNNER_READY_MS);
    while (!this.stopped && Date.now() < until) {
      try {
        const st = await manager.controlRequest(this.id, { subtype: 'mcp_status' }, 'tool status', 5000);
        this.servers = Array.isArray(st?.mcpServers) ? st.mcpServers : [];
        if (this.servers.length && !this.servers.some((s: any) => s?.status === 'pending')) break;
      } catch { /* the process is still starting */ }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    if (this.stopped) return;
    if (this.o.capture !== false && this.o.onCatalog) {
      // One message, and its request goes to the stub: the CLI sends its whole tool list with it.
      try { manager.sendMessage(this.id, 'catalog'); } catch { /* gone */ }
      await Promise.race([catalogIn, new Promise((r) => setTimeout(r, 10_000))]);
      if (captured) { try { this.o.onCatalog(captured, this.servers); } catch (err) { console.warn('[voice] the catalog could not be kept:', err); } }
    }
    stub.close();
    this.stub = null;
  }

  /** Wait until the servers are up (or the start gave up). */
  async ready(): Promise<void> { this.start(); await this.readyP; }

  /** Run one tool. The caller checked voiceMayCall. Never throws. */
  async call(name: string, args: Record<string, unknown>): Promise<CallResult> {
    if (this.stopped) return { ok: false, text: 'The voice session ended.' };
    await this.ready();
    const { manager } = this.o;
    if (!manager.controlRequest || !manager.isAlive(this.id)) return { ok: false, text: 'The tool runner is not running.' };
    try {
      const r = await manager.controlRequest(this.id, { subtype: 'mcp_call', tool: name, arguments: args }, 'tool call', this.o.callTimeoutMs ?? CALL_TIMEOUT_MS);
      return { ok: r?.isError !== true, text: resultText(r) || '(the tool gave no text)' };
    } catch (err) {
      return { ok: false, text: redactKeys(err instanceof Error ? err.message : String(err)).slice(0, 300) };
    }
  }

  stop(): void {
    this.stopped = true;
    try { this.stub?.close(); } catch { /* closed */ }
    this.stub = null;
    try { if (this.o.manager.isAlive(this.id)) this.o.manager.kill(this.id); } catch { /* gone */ }
  }
}
