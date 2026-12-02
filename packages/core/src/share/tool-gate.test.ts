import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_SHARE_TOOLS, FULL_CONTROL_TOOLS, TOOL_GROUPS, denyOutput, needsAsk, toolAllowed, toolDenied, toolDeniedSync, toolsProblem, type ViewerTurn } from './tool-gate.js';

const cwd = fs.realpathSync(os.tmpdir());
const ctx = { fetch: { ownHosts: ['mac'], ownPorts: [3456], lookup: async () => ['93.184.215.14'] } };
const turn = (over: Partial<ViewerTurn> = {}): ViewerTurn => ({ shareId: 's', nonce: 'n'.repeat(24), name: 'Ana', tools: ['Read', 'Grep'], phase: 'open', cwd, ...over });

describe('tool groups (review item 4)', () => {
  test('talk only by default; the groups', () => {
    expect(DEFAULT_SHARE_TOOLS).toEqual([]);
    expect(TOOL_GROUPS.read).toEqual(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead']);
    expect(TOOL_GROUPS.search).toEqual(['WebSearch']);
    expect(TOOL_GROUPS.fetch).toEqual(['WebFetch']);
    expect(FULL_CONTROL_TOOLS).toEqual(expect.arrayContaining(['Edit', 'Write', 'Bash']));
  });
});

describe('toolsProblem: what a share may allow', () => {
  test('read and search are fine with any approval', () => {
    expect(toolsProblem(['Read', 'Grep', 'WebSearch'], 'allow')).toBeNull();
  });
  test('edit and run (full control of this Mac) need approval "ask"', () => {
    expect(toolsProblem(['Edit'], 'filter')).toMatch(/full control/);
    expect(toolsProblem(['Bash'], 'allow')).toMatch(/full control/);
    expect(toolsProblem(['Edit', 'Bash'], 'ask')).toBeNull();
  });
  test('no wildcard, one entry per MCP server, never dispatch/doppler/secret servers', () => {
    expect(toolsProblem(['mcp__*'], 'ask')).toMatch(/wildcard/);
    expect(toolsProblem(['mcp__github__search'], 'ask')).toMatch(/one whole MCP server/);
    for (const s of ['dispatch', 'doppler', 'my-secrets', 'vault']) expect(toolsProblem([`mcp__${s}`], 'ask'), s).toMatch(/never/);
  });
  test('Agent, Task, Skill, SlashCommand and unknown names are refused', () => {
    for (const t of ['Agent', 'Task', 'Skill', 'SlashCommand', 'TodoWrite', 'read']) expect(toolsProblem([t], 'ask'), t).not.toBeNull();
  });
});

describe('toolAllowed', () => {
  test('exact names; an MCP tool by its server entry; never a secret tool', () => {
    expect(toolAllowed(['Read'], 'Read')).toBe(true);
    expect(toolAllowed(['Read'], 'Bash')).toBe(false);
    expect(toolAllowed(['mcp__github'], 'mcp__github__search')).toBe(true);
    expect(toolAllowed(['mcp__github'], 'mcp__jira__search')).toBe(false);
    expect(toolAllowed(['mcp__plugin-previews'], 'mcp__plugin-previews__inbox_secret')).toBe(false);
    expect(toolAllowed(['mcp__plugin-previews'], 'mcp__plugin-previews__preview')).toBe(true);
    expect(toolAllowed(['mcp__dispatch'], 'mcp__dispatch__message_thread')).toBe(false);
    expect(toolAllowed(['Agent'], 'Agent')).toBe(false);
  });
});

describe('toolDenied: phases, allowlist, input rules', () => {
  test('pending and closed deny every tool', async () => {
    expect(await toolDenied(turn({ phase: 'pending' }), 'Read', { file_path: path.join(cwd, 'x') }, ctx)).toMatch(/not started/);
    expect(await toolDenied(turn({ phase: 'closed' }), 'Read', { file_path: path.join(cwd, 'x') }, ctx)).toMatch(/stopped/);
  });
  test('open: an allowed tool inside the working directory passes; outside or not listed is denied with the name', async () => {
    expect(await toolDenied(turn(), 'Read', { file_path: path.join(cwd, 'x') }, ctx)).toBeNull();
    expect(await toolDenied(turn(), 'Read', { file_path: '/etc/passwd' }, ctx)).toMatch(/Ana/);
    expect(await toolDenied(turn(), 'Bash', { command: 'ls' }, ctx)).toMatch(/allows only: Read, Grep/);
    expect(await toolDenied(turn(), '', {}, ctx)).not.toBeNull();
  });
  test('WebFetch: the async check resolves DNS; the sync check (Pretty can_use_tool) does the rest', async () => {
    const t = turn({ tools: ['WebFetch'] });
    expect(await toolDenied(t, 'WebFetch', { url: 'https://example.com' }, ctx)).toBeNull();
    const priv = { fetch: { ...ctx.fetch, lookup: async () => ['10.0.0.1'] } };
    expect(await toolDenied(t, 'WebFetch', { url: 'https://example.com' }, priv)).toMatch(/private/);
    expect(toolDeniedSync(t, 'WebFetch', { url: 'http://localhost:3456/api' }, ctx)).toMatch(/local/);
    expect(toolDeniedSync(t, 'WebFetch', { url: 'https://example.com' }, ctx)).toBeNull();
  });
  test('a DNS failure in the check denies (never throws)', async () => {
    const boom = { fetch: { ...ctx.fetch, lookup: async () => { throw new Error('x'); } } };
    expect(await toolDenied(turn({ tools: ['WebFetch'] }), 'WebFetch', { url: 'https://example.com' }, boom)).not.toBeNull();
  });
  test('denyOutput is the PreToolUse deny JSON', () => {
    expect(denyOutput('no')).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no' } });
  });
});

describe('security review 2 (Fable): M4, the session working directory', () => {
  const proj = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-m4-')));
  fs.mkdirSync(path.join(proj, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'sub', 'a.txt'), 'x');
  const t = turn({ cwd: proj, tools: ['Read', 'Grep', 'Glob', 'WebSearch'] });
  test('a session cwd outside the turn working directory denies every tool', async () => {
    expect(await toolDenied(t, 'WebSearch', { query: 'x' }, { ...ctx, sessionCwd: os.homedir() })).toMatch(/working directory/);
    expect(await toolDenied(t, 'Read', { file_path: '.zsh_history' }, { ...ctx, sessionCwd: os.homedir() })).not.toBeNull();
    expect(toolDeniedSync(t, 'WebSearch', { query: 'x' }, { ...ctx, sessionCwd: '/' })).not.toBeNull();
  });
  test('a relative path resolves against the session cwd when it is inside', async () => {
    expect(await toolDenied(t, 'Read', { file_path: 'a.txt' }, { ...ctx, sessionCwd: path.join(proj, 'sub') })).toBeNull();
    expect(await toolDenied(t, 'Read', { file_path: '../../x' }, { ...ctx, sessionCwd: path.join(proj, 'sub') })).not.toBeNull();
    expect(await toolDenied(t, 'WebSearch', { query: 'x' }, { ...ctx, sessionCwd: proj })).toBeNull();
  });
  test('Grep and Glob with no path are refused', async () => {
    expect(await toolDenied(t, 'Grep', { pattern: 'x', glob: '*.ts' }, ctx)).toMatch(/path/);
    expect(await toolDenied(t, 'Glob', { pattern: '**/*.ts' }, ctx)).toMatch(/path/);
    expect(await toolDenied(t, 'Grep', { pattern: 'x', path: path.join(proj, 'sub'), glob: '*.ts' }, ctx)).toBeNull();
  });
});

describe('security review 2 (Fable): M6 MCP servers, M8 WebFetch', () => {
  test('M6: every MCP entry is full control and needs approval "ask"', () => {
    expect(toolsProblem(['mcp__playwright'], 'allow')).toMatch(/ask/);
    expect(toolsProblem(['mcp__playwright__*'], 'filter')).toMatch(/ask/);
    expect(toolsProblem(['mcp__playwright__*'], 'ask')).toBeNull();
    expect(needsAsk('mcp__x__*')).toBe(true);
    expect(needsAsk('WebFetch')).toBe(true);
    expect(needsAsk('Read')).toBe(false);
  });
  test('M6: the web format mcp__<server>__* is a whole-server grant; one tool or a partial wildcard is not', () => {
    expect(toolsProblem(['mcp__github__*'], 'ask')).toBeNull();
    expect(toolsProblem(['mcp__github__search'], 'ask')).not.toBeNull();
    expect(toolsProblem(['mcp__github__sea*'], 'ask')).not.toBeNull();
    expect(toolsProblem(['mcp__*__*'], 'ask')).not.toBeNull();
    for (const s of ['dispatch', 'doppler', 'my-secrets']) expect(toolsProblem([`mcp__${s}__*`], 'ask'), s).toMatch(/never/);
    expect(toolAllowed(['mcp__github__*'], 'mcp__github__search')).toBe(true);
    expect(toolAllowed(['mcp__github__*'], 'mcp__jira__search')).toBe(false);
    expect(toolAllowed(['mcp__dispatch__*'], 'mcp__dispatch__message_thread')).toBe(false);
  });
  test('M6: with the thread\'s servers given, a server it was not started with is refused', () => {
    expect(toolsProblem(['mcp__github__*'], 'ask', ['github', 'jira'])).toBeNull();
    expect(toolsProblem(['mcp__playwright__*'], 'ask', ['github'])).toMatch(/not.*this thread/);
    expect(toolsProblem(['mcp__github'], 'ask', [])).toMatch(/not.*this thread/);
  });
  test('M8: WebFetch needs approval "ask"', () => {
    expect(toolsProblem(['WebFetch'], 'filter')).toMatch(/ask/);
    expect(toolsProblem(['WebFetch'], 'allow')).toMatch(/ask/);
    expect(toolsProblem(['WebFetch'], 'ask')).toBeNull();
  });
  test('M8: WebFetch only on the default ports 80 and 443', () => {
    const t = turn({ tools: ['WebFetch'] });
    expect(toolDeniedSync(t, 'WebFetch', { url: 'https://example.com:8443/' }, ctx)).toMatch(/port/);
    expect(toolDeniedSync(t, 'WebFetch', { url: 'http://example.com:8080/' }, ctx)).toMatch(/port/);
    expect(toolDeniedSync(t, 'WebFetch', { url: 'http://example.com:443/' }, ctx)).toMatch(/port/);
    expect(toolDeniedSync(t, 'WebFetch', { url: 'https://example.com:443/' }, ctx)).toBeNull();
    expect(toolDeniedSync(t, 'WebFetch', { url: 'http://example.com:80/' }, ctx)).toBeNull();
  });
});
