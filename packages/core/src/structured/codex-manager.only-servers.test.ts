// StructuredSpawnOpts.onlyMcpServers + ephemeral (Chat on Codex, 2026-11-28), on the REAL Codex manager
// against the fake `codex app-server`: the wire frames prove what the thread gets.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexStructuredSessionManager } from './codex-manager.js';
import { codexTurnSpawn, REPORT_TURN_CODEX_CONFIG } from '../endless/codex-turn.js';

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'tests', 'structured', 'fake-codex-app-server.mjs');
const managers: CodexStructuredSessionManager[] = [];
const ENV_KEYS = ['CODEX_FAKE_LOG', 'CODEX_FAKE_MCP_SERVERS', 'CODEX_FAKE_MCP_TOOLS'] as const;
afterEach(() => { for (const m of managers.splice(0)) m.killAll(); for (const k of ENV_KEYS) delete process.env[k]; });

function setup(env: { servers?: string; tools?: string }) {
  const log = path.join(os.tmpdir(), `codex-only-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.ndjson`);
  process.env.CODEX_FAKE_LOG = log;
  if (env.servers !== undefined) process.env.CODEX_FAKE_MCP_SERVERS = env.servers;
  if (env.tools !== undefined) process.env.CODEX_FAKE_MCP_TOOLS = env.tools;
  const m = new CodexStructuredSessionManager();
  managers.push(m);
  const frames = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { m, frames };
}
const until = (m: CodexStructuredSessionManager, ev: string, id: string, ms = 8000) => new Promise<any[]>((resolve, reject) => {
  const t = setTimeout(() => { m.off(ev, on); reject(new Error(`timeout waiting for ${ev}`)); }, ms);
  const on = (tid: string, ...rest: any[]) => { if (tid === id) { clearTimeout(t); m.off(ev, on); resolve(rest); } };
  m.on(ev, on);
});
const memory = { command: 'node', args: ['memory-mcp.js'], env: { DISPATCH_PORT: '3999', DISPATCH_AUTH: '${DISPATCH_AUTH}' } };
/** A Chat report turn's spawn options, with the fake app-server in place of `codex`. */
const reportTurn = (over: object = {}) => ({
  ...codexTurnSpawn({ workDir: process.cwd(), systemPrompt: 'SYS', memory, specs: [], key: 'dck_test', reportTurn: true }),
  command: process.execPath, args: [fake], ...over,
});

describe('a Codex thread limited to some MCP servers (fail closed)', () => {
  it('turns every other configured server off, starts ephemeral, and runs', async () => {
    const { m, frames } = setup({ servers: 'memory,google,databricks', tools: 'memory:3,google:8,databricks:9' });
    const session = until(m, 'session', 'chat-1');
    m.spawn('chat-1', reportTurn());
    await session;
    const start = frames().find((f) => f.method === 'thread/start')!.params;
    expect(start.ephemeral).toBe(true);
    expect(start.sandbox).toBe('read-only');
    expect(start.approvalPolicy).toBe('untrusted');
    expect(start.config['mcp_servers.google.enabled']).toBe(false);
    expect(start.config['mcp_servers.databricks.enabled']).toBe(false);
    expect(start.config['mcp_servers.memory.enabled']).toBeUndefined();
    expect(start.config['mcp_servers.memory'].env.DISPATCH_AUTH).toBe('dck_test');
    for (const [k, v] of Object.entries(REPORT_TURN_CODEX_CONFIG)) expect(start.config[k]).toEqual(v);
    expect(frames().some((f) => f.method === 'mcpServerStatus/list')).toBe(true);
  });

  it('fails the start when a server the config did not name (a plugin, an app) still has tools', async () => {
    const { m } = setup({ servers: 'memory', tools: 'memory:3,codex_apps:622' });
    const failed = until(m, 'failed', 'chat-2');
    const errors: any[] = [];
    m.on('event', (id, e) => { if (id === 'chat-2' && e?.subtype === 'spawn_error') errors.push(e); });
    m.spawn('chat-2', reportTurn());
    await failed;
    expect(errors[0].message).toMatch(/codex_apps/);
  });

  it('fails the start when the config cannot be read', async () => {
    const { m, frames } = setup({ tools: 'memory:3' }); // no CODEX_FAKE_MCP_SERVERS: config/read answers {}
    const failed = until(m, 'failed', 'chat-3');
    const errors: any[] = [];
    m.on('event', (id, e) => { if (id === 'chat-3' && e?.subtype === 'spawn_error') errors.push(e); });
    m.spawn('chat-3', reportTurn());
    await failed;
    expect(errors[0].message).toMatch(/config/);
    expect(frames().some((f) => f.method === 'thread/start')).toBe(false);
  });

  // SEC-07: what reaches the wire when a report turn's model asks for a shell, a write or another server's tool.
  it('a Chat report turn declines a shell command, a file patch and a non-memory MCP tool, and allows a memory tool', async () => {
    const { m, frames } = setup({ servers: 'memory,google', tools: 'memory:3,google:8' });
    let surfaced = false;
    m.on('permission', () => { surfaced = true; });
    const session = until(m, 'session', 'chat-5');
    m.spawn('chat-5', reportTurn());
    await session;
    const answerTo = async (text: string, method: string) => {
      const before = frames().filter((f) => f.response === method).length;
      m.sendMessage('chat-5', text);
      for (let k = 0; k < 100; k++) {
        const got = frames().filter((f) => f.response === method);
        if (got.length > before) return got[got.length - 1].result;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`no answer to ${method}`);
    };
    expect(await answerTo('exec echo hi > /tmp/pwned', 'item/commandExecution/requestApproval')).toEqual({ decision: 'decline' });
    expect(await answerTo('patch /tmp/pwned.txt', 'item/fileChange/requestApproval')).toEqual({ decision: 'decline' });
    expect((await answerTo('mcp google gmail_search', 'mcpServer/elicitation/request') as any).action).not.toBe('accept');
    expect((await answerTo('mcp memory zoom', 'mcpServer/elicitation/request') as any).action).toBe('accept');
    expect(surfaced).toBe(false); // nothing is put in front of a person: a report turn has no one to ask
  });

  it('a thread with no limit asks for neither the config nor the server list', async () => {
    const { m, frames } = setup({ servers: 'memory,google', tools: 'memory:3,google:8' });
    const session = until(m, 'session', 'chat-4');
    m.spawn('chat-4', { ...codexTurnSpawn({ workDir: process.cwd(), systemPrompt: 'SYS', memory, specs: [], key: 'k', reportTurn: false }), command: process.execPath, args: [fake] });
    await session;
    const start = frames().find((f) => f.method === 'thread/start')!.params;
    expect(start.sandbox).toBe('workspace-write'); // the manager default, as a Pretty Codex thread
    expect(start.config['mcp_servers.google.enabled']).toBeUndefined();
    expect(start.config['features.shell_tool']).toBeUndefined();
    expect(frames().some((f) => f.method === 'config/read' || f.method === 'mcpServerStatus/list')).toBe(false);
  });
});
