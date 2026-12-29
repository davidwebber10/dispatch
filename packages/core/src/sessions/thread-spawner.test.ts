// ThreadSpawner and SpawnInjection alone: built from their typed inputs, with no SessionService.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';
import { KeyRegistry } from '../auth/principals.js';
import { ThreadConfigStore } from './thread-config.js';
import { ThreadKeys } from './thread-keys.js';
import { emptySessionWiring, type SessionWiring } from './session-wiring.js';
import { SpawnInjection, AGENCY_MCP_SERVER } from './spawn-injection.js';
import { ThreadSpawner, disallowedToolsFor, CONVERSATION_LOST_NOTICE, HOSTED_CLAUDE_SHELL, hostedClaudeShell } from './thread-spawner.js';
import { clearTranscriptPathCache } from './transcript-path.js';
import { encodeClaudeProjectDir } from '../platform/encode.js';
import { gatewayInfo, instructionsInPromptOnly, osServerSpecs, setGatewayInfo, setInstructionsInPrompt } from '../os/os-servers.js';
import { parseModelAccess, setCompanyModelSource } from '../os/company-model.js';
import { setBoxLogForTest } from '../os/box-log.js';
import { setPrivsepForTest } from '../privsep/config.js';
import { setKeyBindingActiveForTest } from '../privsep/key-binding.js';

class FakePty {
  alive = new Set<string>();
  spawns: { id: string; args: string[]; cwd: string; env?: Record<string, string> }[] = [];
  isAlive(id: string) { return this.alive.has(id); }
  spawn(id: string, _command: string, args: string[], cwd: string, env?: Record<string, string>) { this.spawns.push({ id, args, cwd, env }); this.alive.add(id); return 4242; }
}

class FakeManager extends EventEmitter {
  live = new Set<string>();
  spawns: { id: string; opts: any }[] = [];
  fail: Error | null = null;
  isAlive(id: string) { return this.live.has(id); }
  spawn(id: string, opts: any) { if (this.fail) throw this.fail; this.spawns.push({ id, opts }); this.live.add(id); return 77; }
}

let tmp: string;
let db: Database.Database;
let pty: FakePty;
let mgr: FakeManager;
let reg: KeyRegistry;
let wiring: SessionWiring;
let injection: SpawnInjection;
let spawner: ThreadSpawner;
const savedCap = process.env.DISPATCH_MAX_LIVE_THREADS;
const mcpFile = (id: string) => path.join(tmp, 'data', `thread-${id}.mcp.json`);

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-spawner-'));
  fs.mkdirSync(path.join(tmp, 'proj'));
  db = new Database(':memory:');
  initSchema(db);
  sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 'p', workingDir: path.join(tmp, 'proj') });
  pty = new FakePty();
  mgr = new FakeManager();
  reg = new KeyRegistry();
  wiring = emptySessionWiring();
  wiring.threadKeys = new ThreadKeys(reg, { keyDir: path.join(tmp, 'keys') });
  wiring.daemonApi = 'http://127.0.0.1:41999';
  const configStore = new ThreadConfigStore(db);
  injection = new SpawnInjection({ db, configStore, wiring, mcpConfigPath: path.join(tmp, 'data', 'mcp.json') });
  spawner = new ThreadSpawner({
    db, configStore, pty: pty as any, wiring, injection,
    threads: { structuredManagerFor: (type) => (['claude-code', 'codex', 'opencode'].includes(type) ? (mgr as any) : undefined), codexEffortFor: () => undefined, onTerminalChanged: () => {} },
  });
});
afterEach(() => {
  if (savedCap === undefined) delete process.env.DISPATCH_MAX_LIVE_THREADS; else process.env.DISPATCH_MAX_LIVE_THREADS = savedCap;
  try { db.close(); } catch { /* noop */ }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('a saved Claude conversation with no transcript on disk', () => {
  let home: string;
  let savedHome: string | undefined;
  let posted: any[];
  beforeEach(() => {
    savedHome = process.env.HOME;
    home = path.join(tmp, 'home');
    fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
    process.env.HOME = home;
    clearTranscriptPathCache();
    posted = [];
    (mgr as any).postEvent = (id: string, ev: any) => posted.push({ id, ev });
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    clearTranscriptPathCache();
  });

  it('starts a new conversation (no -r), clears the id, and says so in the thread', () => {
    terminalsDb.create(db, { id: 'g', sessionId: 's1', type: 'claude-code', label: 'g', externalId: 'ghost-1', config: { transport: 'structured' } });
    spawner.spawnTerminal('g');
    expect(mgr.spawns[0].opts.args).not.toContain('-r');
    expect(mgr.spawns[0].opts.resumeId).toBeUndefined();
    expect(terminalsDb.getById(db, 'g')!.external_id).toBeNull();
    expect(JSON.parse(terminalsDb.getById(db, 'g')!.config!).lostConversation.externalId).toBe('ghost-1');
    expect(posted).toHaveLength(1);
    expect(posted[0].ev).toMatchObject({ type: 'system', subtype: 'dispatch_notice', level: 'warning', message: CONVERSATION_LOST_NOTICE });
  });

  it('resumes with -r, and posts nothing, when the transcript is there', () => {
    const dir = path.join(home, '.claude', 'projects', encodeClaudeProjectDir(path.join(tmp, 'proj'), 'darwin'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'real-1.jsonl'), '{}\n');
    terminalsDb.create(db, { id: 'r', sessionId: 's1', type: 'claude-code', label: 'r', externalId: 'real-1', config: { transport: 'structured' } });
    spawner.spawnTerminal('r');
    expect(mgr.spawns[0].opts.args).toContain('-r');
    expect(mgr.spawns[0].opts.args).toContain('real-1');
    expect(terminalsDb.getById(db, 'r')!.external_id).toBe('real-1');
    expect(posted).toEqual([]);
  });

  it('every Claude thread starts with a 30 second MCP startup timeout in its inline settings', () => {
    terminalsDb.create(db, { id: 'm', sessionId: 's1', type: 'claude-code', label: 'm', config: { transport: 'structured' } });
    spawner.spawnTerminal('m');
    const args: string[] = mgr.spawns[0].opts.args;
    const inline = args.filter((a, i) => args[i - 1] === '--settings').map((a) => JSON.parse(a));
    expect(inline.some((j) => j?.env?.MCP_TIMEOUT === '30000')).toBe(true);
  });
});

describe('ThreadSpawner', () => {
  it('a structured spawn writes the MCP config and mints one key', () => {
    terminalsDb.create(db, { id: 'p', sessionId: 's1', type: 'claude-code', label: 'p', config: { transport: 'structured' } });
    spawner.spawnTerminal('p');
    expect(mgr.spawns.length).toBe(1);
    expect(pty.spawns).toEqual([]);
    expect(reg.size()).toBe(1);
    expect(mgr.spawns[0].opts.env.DISPATCH_AUTH).toMatch(/^dtk_/);
    const written = JSON.parse(fs.readFileSync(mcpFile('p'), 'utf8'));
    expect(Object.keys(written.mcpServers)).toEqual([AGENCY_MCP_SERVER]);
    expect(JSON.stringify(written)).not.toContain(mgr.spawns[0].opts.env.DISPATCH_AUTH); // the file holds a reference, never the key
    spawner.spawnTerminal('p'); // alive: no second process, no second key
    expect(mgr.spawns.length).toBe(1);
    expect(reg.size()).toBe(1);
  });

  it('a spawn with no room in the project throws the cap error', () => {
    process.env.DISPATCH_MAX_LIVE_THREADS = '2';
    terminalsDb.create(db, { id: 'a', sessionId: 's1', type: 'claude-code', label: 'a' });
    terminalsDb.create(db, { id: 'b', sessionId: 's1', type: 'claude-code', label: 'b', config: { transport: 'structured' } });
    expect(() => spawner.assertRoomForLiveThread('s1')).not.toThrow();
    spawner.spawnTerminal('a');
    spawner.spawnTerminal('b');
    expect(spawner.liveThreadCount('s1')).toBe(2);
    expect(() => spawner.assertRoomForLiveThread('s1')).toThrow('This project already has 2 live threads (the limit is 2). Archive or stop some, or raise DISPATCH_MAX_LIVE_THREADS.');
    process.env.DISPATCH_MAX_LIVE_THREADS = '0';
    expect(() => spawner.assertRoomForLiveThread('s1')).not.toThrow();
  });

  it('a CLI spawn that throws revokes the key it minted', () => {
    terminalsDb.create(db, { id: 'a', sessionId: 's1', type: 'claude-code', label: 'a' });
    pty.spawn = () => { throw new Error('spawn ENOENT'); };
    expect(() => spawner.spawnTerminal('a')).toThrow('spawn ENOENT');
    expect(reg.size()).toBe(0);
  });

  it('a structured spawn that throws revokes its key and ensureStructuredAlive keeps the cause', () => {
    terminalsDb.create(db, { id: 'p', sessionId: 's1', type: 'claude-code', label: 'p', config: { transport: 'structured' } });
    mgr.fail = new Error('claude is not installed');
    expect(spawner.ensureStructuredAlive('p')).toBe(false);
    expect(spawner.lastSpawnError.get('p')).toBe('claude is not installed');
    expect(reg.size()).toBe(0);
    mgr.fail = null;
    expect(spawner.ensureStructuredAlive('p')).toBe(true);
    expect(spawner.lastSpawnError.has('p')).toBe(false);
  });

  it('a spawn with no key registry mints nothing and adds no key variable', () => {
    wiring.threadKeys = null;
    terminalsDb.create(db, { id: 'a', sessionId: 's1', type: 'claude-code', label: 'a' });
    spawner.spawnTerminal('a');
    expect(pty.spawns[0].env).toEqual({ DISPATCH_TERMINAL_ID: 'a', MCP_TIMEOUT: '30000' });
    const args = pty.spawns[0].args;
    expect(JSON.parse(args[args.indexOf('--settings') + 1])).toEqual({ env: { MCP_TIMEOUT: '30000' }, cleanupPeriodDays: 3650 });
    expect(terminalsDb.getById(db, 'a')!.pid).toBe(4242);
  });

  // The CLI keeps only the LAST --settings flag (claude-code.ts). A second inline flag after the hooks
  // file dropped every hook of a CLI thread: no status, no share gate (E2E 2026-12-01; on main since 30e77da0).
  it('a CLI Claude thread with a hooks file gets ONE --settings: the file, holding the hooks and Dispatch\'s settings', () => {
    wiring.statusContext = { serverUrl: 'http://127.0.0.1:9', hooksDir: path.join(tmp, 'hooks'), codexHelperPath: '/x' };
    terminalsDb.create(db, { id: 'h', sessionId: 's1', type: 'claude-code', label: 'h' });
    spawner.spawnTerminal('h');
    const args: string[] = pty.spawns[0].args;
    expect(args.filter((a) => a === '--settings')).toHaveLength(1);
    const file = args[args.indexOf('--settings') + 1];
    expect(file).toBe(path.join(tmp, 'hooks', 'h.json'));
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(settings.hooks?.Stop).toBeTruthy();
    expect(settings.env).toMatchObject({ MCP_TIMEOUT: '30000' });
    expect(settings.cleanupPeriodDays).toBe(3650);
  });

  it('a coordinator is never started on the CLI transport', () => {
    terminalsDb.create(db, { id: 'co', sessionId: 's1', type: 'claude-code', label: 'co', config: { role: 'coordinator' } });
    expect(() => spawner.spawnTerminal('co')).toThrow(/without a governed coordinator-capable structured transport/);
    expect(pty.spawns).toEqual([]);
  });

  it('disallowedToolsFor: only a coordinator and a role run lose tools', () => {
    expect(disallowedToolsFor({})).toBeUndefined();
    expect(disallowedToolsFor({ role: 'agent' })).toBeUndefined();
    expect(disallowedToolsFor({ role: 'coordinator' })!.length).toBeGreaterThan(0);
    expect(disallowedToolsFor({ roleAuthority: 'read' })!.length).toBeGreaterThan(0);
  });
});

describe('SpawnInjection', () => {
  it('the MCP config of a thread is one file beside the anchor path; removing it refuses a name that is not a plain id', () => {
    expect(injection.perTerminalMcpConfigPath('abc')).toBe(mcpFile('abc'));
    fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
    fs.writeFileSync(mcpFile('abc'), '{}');
    fs.writeFileSync(path.join(tmp, 'victim'), 'keep');
    for (const id of ['../victim', 'a/b', '..', '']) injection.removeThreadMcpConfig(id);
    expect(fs.existsSync(path.join(tmp, 'victim'))).toBe(true);
    injection.removeThreadMcpConfig('abc');
    expect(fs.existsSync(mcpFile('abc'))).toBe(false);
  });

  it('the address of the daemon: the set address, else the status context, else the bound port, else none', () => {
    expect(injection.apiUrl()).toBe('http://127.0.0.1:41999');
    wiring.daemonApi = null;
    expect(injection.apiUrl()).toBeNull();
    wiring.daemonPort = 4100;
    expect(injection.apiUrl()).toBe('http://127.0.0.1:4100');
    wiring.statusContext = { serverUrl: 'http://localhost:9/', hooksDir: tmp, codexHelperPath: '/x' };
    expect(injection.apiUrl()).toBe('http://localhost:9');
  });

  it('the plugin servers are added after the others and the thread row records every server name', () => {
    terminalsDb.create(db, { id: 'a', sessionId: 's1', type: 'claude-code', label: 'a', config: { keep: 1 } });
    const specs = [{ name: 'dispatch', command: 'node', args: [] }];
    const prompts: string[] = [];
    injection.applyPluginInjection('a', 'claude-code', specs, prompts); // no plugin system: nothing changes
    expect(specs.length).toBe(1);
    expect(JSON.parse(terminalsDb.getById(db, 'a')!.config!)).toEqual({ keep: 1 });
    const seen: [string, string[]][] = [];
    wiring.onSpawned = (id, tools) => { seen.push([id, tools]); };
    wiring.pluginInjection = (harness, sessionId) => ({ specs: [{ name: `plug-${harness}-${sessionId}`, command: 'node', args: [] }], prompts: ['use the plug'], toolNames: [] });
    injection.applyPluginInjection('a', 'claude-code', specs, prompts);
    expect(specs.map((s) => s.name)).toEqual(['dispatch', 'plug-claude-code-s1']);
    expect((specs[1] as { env?: Record<string, string> }).env).toEqual({ DISPATCH_API: 'http://127.0.0.1:41999' });
    expect(prompts).toEqual(['use the plug']);
    expect(JSON.parse(terminalsDb.getById(db, 'a')!.config!)).toEqual({ keep: 1, toolsAvailable: ['dispatch', 'plug-claude-code-s1'] });
    expect(seen).toEqual([['a', ['dispatch', 'plug-claude-code-s1']]]);
  });

  it('a Claude Code spawn puts the gateway instructions whole into the prompt and records it; a spawn with no text yet does not', () => {
    const rules = 'A rule. '.repeat(1500); // longer than the 4,096 characters Claude Code keeps of a server's instructions
    const before = gatewayInfo();
    const mk = () => osServerSpecs({ daemonApi: 'http://127.0.0.1:1', systems: ['data', 'os'], bridgePath: '/b.js' });
    try {
      // The gateway's first answer is not in: no copy in the prompt, so the server keeps the text.
      setGatewayInfo({ instructions: null, tools: new Map() });
      const early: string[] = [];
      injection.applyPluginInjection('c1', 'claude-code', mk(), early);
      expect(early.join('\n')).not.toContain('THREAD CONTEXT');
      expect(instructionsInPromptOnly('c1')).toBe(false);
      // The next spawn of the same thread has the text: whole in the prompt, one line on the server.
      setGatewayInfo({ instructions: `Call data_guide first. ${rules}THREAD CONTEXT: the last line.`, tools: new Map([['data', ['data_guide']]]) });
      const prompts: string[] = [];
      injection.applyPluginInjection('c1', 'claude-code', mk(), prompts);
      const copy = prompts.find((t) => t.includes(rules));
      expect(copy?.endsWith('THREAD CONTEXT: the last line.')).toBe(true);
      expect(copy).not.toContain('data_guide'); // written as the thread sees the tool
      expect(instructionsInPromptOnly('c1')).toBe(true);
      // Codex carries a server's instructions whole: no prompt copy, the text stays on the server.
      const codex: string[] = [];
      injection.applyPluginInjection('x1', 'codex', mk(), codex);
      expect(codex.join('\n')).not.toContain('THREAD CONTEXT');
      expect(instructionsInPromptOnly('x1')).toBe(false);
    } finally { setGatewayInfo(before); setInstructionsInPrompt('c1', 'claude-code', false); }
  });
});

describe('memory tools (spec 2026-11-17-memory-design.md, section 4.3)', () => {
  it('DISPATCH_MEMORY=1 only for a keyed thread while memory is on', () => {
    terminalsDb.create(db, { id: 'm', sessionId: 's1', type: 'codex', label: 'm', config: { transport: 'structured' } });
    let on = true;
    wiring.pluginInjection = () => ({ specs: [], prompts: [], toolNames: [], memoryTools: on });
    const env = (authEnv: boolean) => {
      const specs = [injection.agencyServerSpec('m', 's1', 0, authEnv)];
      injection.applyPluginInjection('m', 'codex', specs, []);
      return specs[0].env ?? {};
    };
    expect(env(true).DISPATCH_MEMORY).toBe('1');
    expect(env(false).DISPATCH_MEMORY).toBeUndefined(); // no key: no scope
    on = false;
    expect(env(true).DISPATCH_MEMORY).toBeUndefined();
  });
});

// Owner decision 2026-11-12: a chat thread on a hosted box has no status tool and no instruction to
// report a status; a thread with a role keeps both. On a local install (4.6.2) a thread the owner started
// has no report_status either (DISPATCH_REPORT_STATUS=0, no rule), and gets no hosted reply rule.
describe('a hosted chat thread: no status tool, the reply rule', () => {
  // The whole system prompt a structured Claude thread starts with: the appended prompt (argv text or
  // its prompt file) and the MCP prompt the provider adds.
  function systemPromptOf(spawn: { opts: any }): string {
    const args: string[] = spawn.opts.args;
    const parts: string[] = [];
    args.forEach((a, i) => {
      if (args[i - 1] === '--append-system-prompt') parts.push(a);
      if (args[i - 1] === '--append-system-prompt-file') parts.push(fs.readFileSync(a, 'utf8'));
    });
    return parts.join('\n');
  }

  it('host origin: the thread is told who it is, and nothing injected names Dispatch; a native thread is unchanged', () => {
    const origin = { kind: 'host' as const, hostName: 'Acme Hub', assistantName: 'Ask' };
    terminalsDb.create(db, { id: 'host', sessionId: 's1', type: 'claude-code', label: 'host', config: { transport: 'structured' }, origin });
    terminalsDb.create(db, { id: 'native', sessionId: 's1', type: 'claude-code', label: 'native', config: { transport: 'structured' } });
    wiring.toolsAwareness = () => '## CLI tools available via Dispatch\n\n- `gh` — GitHub';
    spawner.spawnTerminal('host');
    spawner.spawnTerminal('native');
    const host = systemPromptOf(mgr.spawns.find((s) => s.id === 'host')!);
    const native = systemPromptOf(mgr.spawns.find((s) => s.id === 'native')!);
    expect(terminalsDb.getById(db, 'host')!.origin).toBe(JSON.stringify(origin));
    expect(host).toContain('You are Ask, the assistant in Acme Hub.');
    expect(host).toContain('PROJECT CONTEXT');
    expect(host).not.toMatch(/Dispatch/);
    expect(native).not.toContain('You are Ask');
    expect(native).toContain('Dispatch can be extended with plugins');
    expect(native).toContain('## CLI tools available via Dispatch');
    // An automation run that names the host identity presents the same way.
    terminalsDb.create(db, { id: 'run', sessionId: 's1', type: 'claude-code', label: 'run', config: { transport: 'structured' }, origin: { kind: 'automation', id: 'digest', runId: 'r1', ...{ hostName: 'Acme Hub', assistantName: 'Ask' } } });
    spawner.spawnTerminal('run');
    const run = systemPromptOf(mgr.spawns.find((s) => s.id === 'run')!);
    expect(run).toContain('You are Ask, the assistant in Acme Hub.');
    expect(run).not.toMatch(/Dispatch/);
    // Server names do not change: allow-lists keep working.
    expect(Object.keys(JSON.parse(fs.readFileSync(mcpFile('host'), 'utf8')).mcpServers)).toEqual([AGENCY_MCP_SERVER]);
  });

  it('the dispatch server and the peer prompt, per thread kind', () => {
    terminalsDb.create(db, { id: 'chat', sessionId: 's1', type: 'claude-code', label: 'chat', config: { transport: 'structured' } });
    terminalsDb.create(db, { id: 'agent', sessionId: 's1', type: 'claude-code', label: 'agent', config: { transport: 'structured', role: 'agent' } });
    const local = injection.agencyServerSpec('chat', 's1', 0, false, false);
    expect(local.env?.DISPATCH_NO_STATUS_TOOL).toBeUndefined();
    expect(local.env?.DISPATCH_REPORT_STATUS).toBe('0');
    const localPrompt = injection.peerPromptFor(terminalsDb.getById(db, 'chat')!);
    expect(localPrompt).not.toContain('report_status');
    expect(localPrompt).not.toContain('YOUR REPLY IS THE ANSWER');
    expect(injection.peerPromptFor(terminalsDb.getById(db, 'agent')!)).toContain('report_status');
    const saved = { base: process.env.OS_BASE_URL, token: process.env.OS_BOX_TOKEN };
    process.env.OS_BASE_URL = 'http://platform.invalid'; process.env.OS_BOX_TOKEN = 'proof-token';
    try {
      expect(injection.isHostedChat('chat')).toBe(true);
      expect(injection.agencyServerSpec('chat', 's1', 0).env?.DISPATCH_NO_STATUS_TOOL).toBe('1');
      const prompt = injection.peerPromptFor(terminalsDb.getById(db, 'chat')!);
      expect(prompt).toContain('YOUR REPLY IS THE ANSWER');
      expect(prompt).not.toMatch(/report_status|report a status|status (tool|report|card)/i);
      expect(prompt).toContain('read_thread');
      expect(injection.isHostedChat('agent')).toBe(false);
      expect(injection.agencyServerSpec('agent', 's1', 0).env?.DISPATCH_NO_STATUS_TOOL).toBeUndefined();
      expect(injection.peerPromptFor(terminalsDb.getById(db, 'agent')!)).toContain('report_status');
    } finally {
      if (saved.base === undefined) delete process.env.OS_BASE_URL; else process.env.OS_BASE_URL = saved.base;
      if (saved.token === undefined) delete process.env.OS_BOX_TOKEN; else process.env.OS_BOX_TOKEN = saved.token;
    }
  });
});

// A Bash command of a Claude Code thread inherited the whole environment of its harness, so `env`
// printed the thread's key into the transcript. On a hosted box the image's shell starts bash without it.
describe('a hosted Claude Code thread: its Bash commands get no key in their environment', () => {
  const saved = { base: process.env.OS_BASE_URL, token: process.env.OS_BOX_TOKEN, profile: process.env.DISPATCH_PROFILE };
  // The developer profile: a CLI thread may start, and the image's harness policy is not read.
  const hosted = (on: boolean) => {
    if (on) { process.env.OS_BASE_URL = 'http://platform.invalid'; process.env.OS_BOX_TOKEN = 'proof-token'; process.env.DISPATCH_PROFILE = 'developer'; }
    else { delete process.env.OS_BASE_URL; delete process.env.OS_BOX_TOKEN; delete process.env.DISPATCH_PROFILE; }
  };
  /** The image has the shell (true) or is an older one without it (false). */
  const image = (has: boolean) => {
    const real = fs.existsSync;
    vi.spyOn(fs, 'existsSync').mockImplementation((f) => (f === HOSTED_CLAUDE_SHELL ? has : real(f)));
  };
  /** Privilege separation, with this process's own user and group as the agent's (a chown to them needs no root). */
  const separated = (bound: boolean) => {
    setPrivsepForTest({ agentUid: process.getuid!(), agentGid: process.getgid!(), stateDir: tmp, agentRunDir: tmp, agentDataDir: tmp, agentHome: tmp } as never);
    setKeyBindingActiveForTest(bound);
  };
  let log: any[];
  beforeEach(() => { log = []; setBoxLogForTest({ sink: (l) => log.push(JSON.parse(l)) }); });
  afterEach(() => {
    vi.restoreAllMocks();
    setBoxLogForTest();
    setPrivsepForTest(undefined);
    setKeyBindingActiveForTest(false);
    if (saved.base === undefined) delete process.env.OS_BASE_URL; else process.env.OS_BASE_URL = saved.base;
    if (saved.token === undefined) delete process.env.OS_BOX_TOKEN; else process.env.OS_BOX_TOKEN = saved.token;
    if (saved.profile === undefined) delete process.env.DISPATCH_PROFILE; else process.env.DISPATCH_PROFILE = saved.profile;
  });
  const unprotected = () => log.filter((l) => l.event === 'thread.shell.unprotected');

  it('hostedClaudeShell: only on a hosted box, only for Claude Code; off, with the reason, when the image has no file', () => {
    image(true);
    expect(hostedClaudeShell('claude-code', true)).toEqual({ shell: HOSTED_CLAUDE_SHELL });
    expect(hostedClaudeShell('claude-code', false)).toBeNull();
    expect(hostedClaudeShell('codex', true)).toBeNull();
    expect(hostedClaudeShell('opencode', true)).toBeNull();
    vi.restoreAllMocks();
    image(false);
    expect(hostedClaudeShell('claude-code', true)).toEqual({ off: 'no-shell-in-image' });
  });

  // Every workload is the one agent user and the key file is readable by its group. Only the key
  // binding makes a key another thread read useless, so without it there is no key file.
  it.skipIf(process.platform === 'win32')('privilege separation: the shell only while keys are bound to their thread', () => {
    image(true);
    separated(false);
    expect(hostedClaudeShell('claude-code', true)).toEqual({ off: 'keys-not-bound' });
    separated(true);
    expect(hostedClaudeShell('claude-code', true)).toEqual({ shell: HOSTED_CLAUDE_SHELL });
    setPrivsepForTest(null); // one user, no separation: the environment is already readable to that user
    setKeyBindingActiveForTest(false);
    expect(hostedClaudeShell('claude-code', true)).toEqual({ shell: HOSTED_CLAUDE_SHELL });
  });

  it.skipIf(process.platform === 'win32')('privilege separation, keys not bound: the thread starts as before, with no key file, and the box log says why', () => {
    hosted(true); image(true); separated(false);
    terminalsDb.create(db, { id: 'p', sessionId: 's1', type: 'claude-code', label: 'p', config: { transport: 'structured' } });
    spawner.spawnTerminal('p');
    const env = mgr.spawns[0].opts.env;
    expect(env.DISPATCH_AUTH).toMatch(/^dtk_/);
    expect(env.CLAUDE_CODE_SHELL).toBeUndefined();
    expect(env.DISPATCH_AUTH_FILE).toBeUndefined();
    expect(fs.existsSync(path.join(tmp, 'keys'))).toBe(false);
    expect(unprotected()).toEqual([expect.objectContaining({ level: 'warn', thread: 'p', reason: 'keys-not-bound' })]);
    expect(JSON.stringify(log)).not.toContain(env.DISPATCH_AUTH);
  });

  it.skipIf(process.platform === 'win32')('privilege separation, keys bound: the key file is for the agent group to read (0640), nobody else', () => {
    hosted(true); image(true); separated(true);
    terminalsDb.create(db, { id: 'p', sessionId: 's1', type: 'claude-code', label: 'p', config: { transport: 'structured' } });
    spawner.spawnTerminal('p');
    const env = mgr.spawns[0].opts.env;
    expect(env.CLAUDE_CODE_SHELL).toBe(HOSTED_CLAUDE_SHELL);
    const st = fs.statSync(env.DISPATCH_AUTH_FILE);
    expect(st.mode & 0o777).toBe(0o640);
    expect(st.gid).toBe(process.getgid!());
    expect(unprotected()).toEqual([]);
  });

  it('a Pretty thread keeps the key itself, and gets the shell and a 0600 key file that goes with the key', () => {
    hosted(true); image(true);
    terminalsDb.create(db, { id: 'p', sessionId: 's1', type: 'claude-code', label: 'p', config: { transport: 'structured' } });
    spawner.spawnTerminal('p');
    const env = mgr.spawns[0].opts.env;
    expect(env.DISPATCH_AUTH).toMatch(/^dtk_/); // Claude Code expands it in its MCP and hook headers
    expect(env.CLAUDE_CODE_SHELL).toBe(HOSTED_CLAUDE_SHELL);
    expect(path.dirname(env.DISPATCH_AUTH_FILE)).toBe(path.join(tmp, 'keys'));
    expect(fs.readFileSync(env.DISPATCH_AUTH_FILE, 'utf8')).toBe(`${env.DISPATCH_AUTH}\n`);
    if (process.platform !== 'win32') expect(fs.statSync(env.DISPATCH_AUTH_FILE).mode & 0o777).toBe(0o600);
    expect(unprotected()).toEqual([]);
    expect(reg.size()).toBe(1);
    wiring.threadKeys!.onStructuredExit('p');
    expect(reg.size()).toBe(0);
    expect(fs.existsSync(env.DISPATCH_AUTH_FILE)).toBe(false);
  });

  it('a company-model thread: the relay token stays in the process, with the shell and the key file', () => {
    hosted(true); image(true);
    terminalsDb.create(db, { id: 'c', sessionId: 's1', type: 'claude-code', label: 'c', config: { transport: 'structured', modelSource: 'company', model: 'claude-opus-5-5' } });
    spawner.spawnTerminal('c');
    const env = mgr.spawns[0].opts.env;
    expect(env.ANTHROPIC_AUTH_TOKEN).toMatch(/^dtk_/);
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(env.DISPATCH_AUTH); // one key, in the two variables the shell removes
    expect(env.CLAUDE_CODE_SHELL).toBe(HOSTED_CLAUDE_SHELL);
    expect(fs.readFileSync(env.DISPATCH_AUTH_FILE, 'utf8').trim()).toBe(env.DISPATCH_AUTH);
  });

  it('a CLI thread: the same three variables', () => {
    hosted(true); image(true);
    terminalsDb.create(db, { id: 'a', sessionId: 's1', type: 'claude-code', label: 'a' });
    spawner.spawnTerminal('a');
    const env = pty.spawns[0].env!;
    expect(env.DISPATCH_AUTH).toMatch(/^dtk_/);
    expect(env.CLAUDE_CODE_SHELL).toBe(HOSTED_CLAUDE_SHELL);
    expect(fs.readFileSync(env.DISPATCH_AUTH_FILE, 'utf8').trim()).toBe(env.DISPATCH_AUTH);
  });

  it('a spawn that throws removes the key file with the key', () => {
    hosted(true); image(true);
    terminalsDb.create(db, { id: 'a', sessionId: 's1', type: 'claude-code', label: 'a' });
    pty.spawn = () => { throw new Error('spawn ENOENT'); };
    expect(() => spawner.spawnTerminal('a')).toThrow('spawn ENOENT');
    expect(reg.size()).toBe(0);
    expect(fs.readdirSync(path.join(tmp, 'keys'))).toEqual([]);
  });

  it('a local install is unchanged and silent; an image without the shell is unchanged and the box log says so', () => {
    for (const [isHosted, hasFile] of [[false, true], [true, false]] as const) {
      vi.restoreAllMocks();
      hosted(isHosted); image(hasFile);
      const id = `t${Number(isHosted)}${Number(hasFile)}`;
      terminalsDb.create(db, { id, sessionId: 's1', type: 'claude-code', label: id, config: { transport: 'structured' } });
      spawner.spawnTerminal(id);
      const env = mgr.spawns[mgr.spawns.length - 1].opts.env;
      expect(env.DISPATCH_AUTH).toMatch(/^dtk_/);
      expect(env.CLAUDE_CODE_SHELL).toBeUndefined();
      expect(env.DISPATCH_AUTH_FILE).toBeUndefined();
    }
    expect(fs.existsSync(path.join(tmp, 'keys'))).toBe(false);
    expect(unprotected()).toEqual([expect.objectContaining({ level: 'warn', thread: 't10', reason: 'no-shell-in-image' })]);
  });

  // The daemon looks for the shell at one path; an image that installs it somewhere else would leave
  // every thread unprotected (only the log line would say so).
  it('the image installs the shell at the path the daemon looks for', () => {
    const dockerfile = fs.readFileSync(fileURLToPath(new URL('../../../../docker/hosted/Dockerfile', import.meta.url)), 'utf8');
    expect(dockerfile).toContain(`COPY --chown=root:root --chmod=0755 docker/hosted/claude-shell.pl ${HOSTED_CLAUDE_SHELL}\n`);
    expect(path.basename(HOSTED_CLAUDE_SHELL)).toBe('bash'); // Claude Code takes no other name (or zsh)
  });

  describe.skipIf(process.platform === 'win32')('the shell itself (docker/hosted/claude-shell.pl)', () => {
    const script = fileURLToPath(new URL('../../../../docker/hosted/claude-shell.pl', import.meta.url));
    const key = `dtk_${'A'.repeat(43)}`; // not a real key
    // No socket as stdin: bash then takes itself for a remote shell and reads ~/.bashrc in place of BASH_ENV.
    const run = (args: string[], env: Record<string, string> = {}) => spawnSync(script, args, {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: '/usr/bin:/bin', HOME: tmp, DISPATCH_AUTH: key, ANTHROPIC_AUTH_TOKEN: key, ...env },
    });

    it('starts bash without the two key variables and keeps the rest, the arguments too', () => {
      const r = run(['-c', 'env; echo "args=$0 $1"', 'zero', 'one'], { DISPATCH_AUTH_FILE: '/run/keys/t.abc', DISPATCH_API: 'http://127.0.0.1:1', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/relay' });
      expect(r.status).toBe(0);
      expect(r.stdout).not.toContain(key);
      expect(r.stdout).not.toMatch(/^(DISPATCH_AUTH|ANTHROPIC_AUTH_TOKEN)=/m);
      expect(r.stdout).toContain('DISPATCH_AUTH_FILE=/run/keys/t.abc');
      expect(r.stdout).toContain('DISPATCH_API=http://127.0.0.1:1');
      expect(r.stdout).toContain('ANTHROPIC_BASE_URL=http://127.0.0.1:1/relay');
      expect(r.stdout).toContain('args=zero one');
    });

    it('keeps a variable whose name is not an identifier, and runs the BASH_ENV file once', () => {
      const count = path.join(tmp, 'bash-env-runs');
      const bashEnv = path.join(tmp, 'bash-env.sh');
      fs.writeFileSync(bashEnv, `echo ran >> '${count}'\n`);
      const r = run(['-c', 'env'], { 'my.var': 'dot', 'my-var': 'dash', BASH_ENV: bashEnv });
      expect(r.stdout).toContain('my.var=dot');
      expect(r.stdout).toContain('my-var=dash');
      expect(fs.readFileSync(count, 'utf8')).toBe('ran\n');
    });

    it('the exit code and a signal of the command are the shell\'s own', () => {
      expect(run(['-c', 'exit 7']).status).toBe(7);
      const killed = run(['-c', 'kill -TERM $$']);
      expect(killed.status).toBeNull();
      expect(killed.signal).toBe('SIGTERM');
    });
  });
});

// Prod 2026-12-04: OS's standing instruction rode inside the Doppler wire, so a box with no Doppler
// connection (every OS business box) dropped it from every thread. It has its own wire now.
describe("OS's standing prompt does not depend on Doppler", () => {
  const OS = 'OS STANDING PROMPT: you work for Acme.';
  const DOPPLER = 'DOPPLER NOTE: use the doppler MCP tools.';
  const dopplerSpec = { name: 'doppler', command: 'node', args: ['/x/doppler.js'] };
  function promptOf(args: string[]): string {
    const parts: string[] = [];
    args.forEach((a, i) => {
      if (args[i - 1] === '--append-system-prompt') parts.push(a);
      if (args[i - 1] === '--append-system-prompt-file') parts.push(fs.readFileSync(a, 'utf8'));
    });
    return parts.join('\n');
  }
  const count = (text: string, needle: string) => text.split(needle).length - 1;
  /** The appended prompt of a terminal (PTY) spawn and of a structured spawn. */
  function spawnBoth(): { terminal: string; structured: string } {
    terminalsDb.create(db, { id: 'pty', sessionId: 's1', type: 'claude-code', label: 'pty', config: {} });
    terminalsDb.create(db, { id: 'st', sessionId: 's1', type: 'claude-code', label: 'st', config: { transport: 'structured' } });
    spawner.spawnTerminal('pty');
    spawner.spawnTerminal('st');
    const p = pty.spawns.find((s) => s.id === 'pty');
    const m = mgr.spawns.find((s) => s.id === 'st');
    expect(p).toBeTruthy();
    expect(m).toBeTruthy();
    return { terminal: promptOf(p!.args), structured: promptOf(m!.opts.args) };
  }

  it('no Doppler, an OS prompt: the OS prompt reaches both spawn paths, once', () => {
    wiring.secretsServerSpec = () => ({ spec: null, prompt: null });
    wiring.osPrompt = () => OS;
    const { terminal, structured } = spawnBoth();
    expect(count(terminal, OS)).toBe(1);
    expect(count(structured, OS)).toBe(1);
    expect(terminal).not.toContain(DOPPLER);
    expect(structured).not.toContain(DOPPLER);
  });

  it('Doppler on and an OS prompt: each prompt once, the doppler server once', () => {
    wiring.secretsServerSpec = () => ({ spec: dopplerSpec, prompt: DOPPLER });
    wiring.osPrompt = () => OS;
    const { terminal, structured } = spawnBoth();
    for (const text of [terminal, structured]) {
      expect(count(text, OS)).toBe(1);
      expect(count(text, DOPPLER)).toBe(1);
    }
    for (const id of ['pty', 'st']) expect(Object.keys(JSON.parse(fs.readFileSync(mcpFile(id), 'utf8')).mcpServers)).toContain('doppler');
  });

  it('neither: no OS prompt and no Doppler note in either path', () => {
    wiring.secretsServerSpec = () => ({ spec: null, prompt: null });
    wiring.osPrompt = () => null;
    const { terminal, structured } = spawnBoth();
    for (const text of [terminal, structured]) {
      expect(text).not.toContain(OS);
      expect(text).not.toContain(DOPPLER);
    }
  });

  it('a Doppler note without the Doppler server is still not injected (unchanged gate)', () => {
    wiring.secretsServerSpec = () => ({ spec: null, prompt: DOPPLER });
    wiring.osPrompt = () => OS;
    const { terminal, structured } = spawnBoth();
    for (const text of [terminal, structured]) {
      expect(text).not.toContain(DOPPLER);
      expect(count(text, OS)).toBe(1);
    }
  });
});

describe('Ask picker on the company relay', () => {
  const config = { askPicker: 'v1', model: 'glm-5-4', modelSource: 'company', transport: 'structured', approvals: 'smart' };
  beforeEach(() => {
    wiring.statusContext = { serverUrl: 'http://127.0.0.1:9', hooksDir: path.join(tmp, 'hooks'), codexHelperPath: '/x' };
    setCompanyModelSource({
      access: () => parseModelAccess({ subscriptionsAllowed: false, threadPicker:
        ['claude-code', 'codex', 'opencode'].map(harness => ({ harness, model: config.model, wire: harness === 'codex' ? 'responses' : 'messages' })) }),
      proxy: () => null, personalClaudeSignedIn: async () => false,
    });
  });
  afterEach(() => setCompanyModelSource(null));

  it.each(['claude-code', 'codex', 'opencode'])('launches %s with only its thread credential and pinned model', type => {
    terminalsDb.create(db, { id: 'picked', sessionId: 's1', type, label: 'test', config });
    spawner.spawnTerminal('picked');
    const opts = mgr.spawns[0].opts;
    expect(opts.model).toBe(config.model);
    expect(opts.modelSource).toBe('company');
    expect(opts.args.join(' ')).not.toContain('dtk_');
    if (type === 'codex') {
      expect(opts.env).toEqual({});
      expect(opts.args).toContain('model_provider="polywood"');
      const provider = opts.threadConfig.model_providers.polywood;
      expect(provider.base_url).toBe(wiring.daemonApi + '/api/os-model/openai/v1');
      expect(provider.http_headers.Authorization).toBe('Bearer ' + opts.threadConfig['shell_environment_policy.set.DISPATCH_AUTH']);
    } else if (type === 'opencode') {
      const file = fs.readFileSync(opts.env.OPENCODE_CONFIG, 'utf8');
      const settings = JSON.parse(file);
      expect(settings.enabled_providers).toEqual(['polywood']);
      expect(settings.model).toBe('polywood/glm-5-4');
      expect(settings.small_model).toBe(settings.model);
      expect(settings.provider.polywood.options.baseURL).toBe(wiring.daemonApi + '/api/os-model/anthropic/v1');
      expect(file).not.toContain(opts.env.DISPATCH_AUTH);
      expect(opts.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1');
    } else {
      expect(opts.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe(config.model);
      expect(opts.env.ANTHROPIC_AUTH_TOKEN).toBe(opts.env.DISPATCH_AUTH);
    }
  });

  it('does not run without a pair grant, or with OpenCode global defaults', () => {
    terminalsDb.create(db, { id: 'bad', sessionId: 's1', type: 'codex', label: 'test', config: { ...config, model: 'other' } });
    expect(() => spawner.spawnTerminal('bad')).toThrow(/available/);
    terminalsDb.create(db, { id: 'oc', sessionId: 's1', type: 'opencode', label: 'test', config });
    wiring.statusContext = null;
    expect(() => spawner.spawnTerminal('oc')).toThrow(/company model/);
    expect(mgr.spawns).toEqual([]);
    expect(pty.spawns).toEqual([]);
  });
});
