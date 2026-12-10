import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { antigravityProvider } from './antigravity.js';
import { splitRules, writeAntigravityHome, RULES_FILE_MAX_BYTES } from './antigravity-home.js';
import { HARNESSES } from './catalog.js';
import { harnessCapabilities } from './capabilities.js';
import { getProvider } from './registry.js';
import { _AUTH_PROBES } from '../setup/detect.js';
import { nonClaudeModelHarness } from '../overseer/spawn-model.js';

describe('the antigravity harness', () => {
  it('is registered, pretty-only, a worker only', () => {
    expect(getProvider('antigravity')).toBe(antigravityProvider);
    expect(HARNESSES.find((h) => h.type === 'antigravity')).toMatchObject({ provider: 'agy', modes: ['pretty'] });
    expect(harnessCapabilities().find((h) => h.type === 'antigravity')!.capabilities).toMatchObject({ resume: false, branch: false, coordinator: false });
    expect(() => antigravityProvider.buildNewCommand({ workDir: '/p' })).toThrow(/Pretty-only/);
  });

  it('builds the headless stream command with the thread folder', () => {
    expect(antigravityProvider.buildStructuredCommand!({ workDir: '/p', antigravityDir: '/h/t1' })).toEqual({
      command: 'agy', args: ['--input-format', 'stream-json', '--output-format', 'stream-json', '--add-dir', '/h/t1'],
    });
  });

  // Fallback catalog when `agy models` is unavailable; live models come from `agy models` (`features.models: 'cli'`).
  it('uses CLI model discovery and ships Gemini fallback models', () => {
    const h = HARNESSES.find((x) => x.type === 'antigravity')!;
    expect(h.features.models).toBe('cli');
    const real = new Set(['gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low',
      'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low',
      'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low']);
    const models = h.models;
    expect(models[0]).toEqual({ label: 'Default', model: null });
    const picked = models.slice(1).map((m) => m.model as string);
    expect(picked.length).toBeGreaterThan(0);
    for (const m of picked) expect(real.has(m)).toBe(true);
    expect(picked).toContain('gemini-4-neon-high');
    expect(picked).toContain('gemini-4-hydrogen-high');
    expect(picked).toContain('gemini-3.8-flash-medium');
  });

  it('places a gemini model id on antigravity', () => {
    expect(nonClaudeModelHarness('Gemini-4-Neon-High')).toBe('antigravity');
  });

  // Recorded from the real CLI on 2026-11-28 (agy 1.5.19): stdout of `agy models`, signed in and signed out.
  it('reads the real agy 1.5.19 output of `agy models`', () => {
    const signedIn = 'Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)\nclaude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)\n';
    const signedOut = 'Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.\n';
    expect(_AUTH_PROBES.agy.read(signedIn)).toBe(true);
    expect(_AUTH_PROBES.agy.read(signedOut)).toBe(false);
    expect(_AUTH_PROBES.agy.read('Fetching available models...\n')).toBe('unknown');
  });

  it('reads the sign-in probe without guessing', () => {
    expect(_AUTH_PROBES.agy.read('gemini-4-neon-high             Gemini 4 Neon (High)\n')).toBe(true);
    expect(_AUTH_PROBES.agy.read('Error: authentication required\n')).toBe(false);
    expect(_AUTH_PROBES.agy.read('some new output')).toBe('unknown');
  });
});

describe('writeAntigravityHome', () => {
  const dir = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-home-')), 't1');

  it('writes the prompt and the MCP servers, owner-only, with no thread key', () => {
    const d = writeAntigravityHome({
      dir: dir(),
      systemPrompt: 'Use Doppler.',
      mcpServers: { dispatch: { command: 'node', args: ['a.js'], env: { DISPATCH_TERMINAL: 't1', DISPATCH_AUTH: 'secret' } } },
    });
    expect(fs.readFileSync(path.join(d, 'AGENTS.md'), 'utf8')).toBe('Use Doppler.');
    const file = path.join(d, '.agents', 'mcp_config.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ mcpServers: { dispatch: { command: 'node', args: ['a.js'], env: { DISPATCH_TERMINAL: 't1' } } } });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  // agy 1.5.19 runs commands in the workspace folder whose full path sorts first, not in its own cwd
  // (measured 2026-11-28). <data dir>/hooks/... sorts before most projects (/Users/x/.dispatch <
  // /Users/x/Sites), so a live thread ran `ls` in this folder. A first rule line names the real folder;
  // with it, pwd, ls and a file write all used the project in a live run.
  it('starts the rules with the working folder, so commands run in the project and not here', () => {
    const d = writeAntigravityHome({ dir: dir(), workDir: '/Users/x/Sites/app', systemPrompt: 'Use Doppler.' });
    const text = fs.readFileSync(path.join(d, 'AGENTS.md'), 'utf8');
    expect(text.startsWith('WORKING FOLDER: your working folder is /Users/x/Sites/app.')).toBe(true);
    expect(text).toContain(`The folder ${d} holds only Dispatch's settings for this thread: never run commands in it and never write files to it.`);
    expect(text.endsWith('Use Doppler.')).toBe(true);
    // With no prompt of its own, the thread still gets the line.
    const bare = writeAntigravityHome({ dir: dir(), workDir: '/p' });
    expect(fs.readFileSync(path.join(bare, 'AGENTS.md'), 'utf8')).toContain('your working folder is /p.');
  });

  it('removes the files of an earlier start', () => {
    const d = dir();
    writeAntigravityHome({ dir: d, systemPrompt: 'x', mcpServers: { a: { command: 'a' } } });
    writeAntigravityHome({ dir: d });
    expect(fs.existsSync(path.join(d, 'AGENTS.md'))).toBe(false);
    expect(fs.existsSync(path.join(d, '.agents', 'mcp_config.json'))).toBe(false);
  });

  it('splits a long prompt into files under the CLI limit, and loses no text', () => {
    const long = `${'é'.repeat(100)}\n`.repeat(200);
    const parts = splitRules(long);
    expect(parts).toHaveLength(2);
    expect(parts.every((p) => Buffer.byteLength(p) <= RULES_FILE_MAX_BYTES)).toBe(true);
    expect(parts.join('')).toBe(long);
    expect(parts.join('')).not.toContain('�');
  });

  // A handoff replay is up to 16,000 tokens (about 64 KB) and rides in the system prompt, after the
  // persona and before the peer-tools rules. Two 24,000-byte files held only the first 48 KB of it.
  it('keeps the whole of a handoff-sized prompt: the newest replay and the peer-tools rules at its end', () => {
    const replay = `${'x'.repeat(99)}\n`.repeat(700); // 70,000 bytes
    const prompt = `Persona.\n\n${replay}\n\nPEER TOOLS: call report_status last.`;
    const d = writeAntigravityHome({ dir: dir(), systemPrompt: prompt });
    const rulesDir = path.join(d, '.agents', 'rules');
    const ruleFiles = fs.readdirSync(rulesDir).sort();
    expect(ruleFiles.length).toBeGreaterThanOrEqual(2);
    const ruleTexts = ruleFiles.map((f) => fs.readFileSync(path.join(rulesDir, f), 'utf8'));
    // A rule file loads on every turn only with the always_on trigger (agy 1.5.18's own rule docs).
    for (const t of ruleTexts) expect(t.startsWith('---\ntrigger: always_on\n---\n')).toBe(true);
    for (const f of [path.join(d, 'AGENTS.md'), ...ruleFiles.map((f) => path.join(rulesDir, f))]) {
      expect(fs.statSync(f).size).toBeLessThanOrEqual(RULES_FILE_MAX_BYTES);
      expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    }
    const body = fs.readFileSync(path.join(d, 'AGENTS.md'), 'utf8') + ruleTexts.map((t) => t.replace(/^---\ntrigger: always_on\n---\n/, '')).join('');
    expect(body).toBe(prompt);
  });

  it('removes the rule files of an earlier, longer prompt', () => {
    const d = dir();
    writeAntigravityHome({ dir: d, systemPrompt: `${'y'.repeat(99)}\n`.repeat(700) });
    writeAntigravityHome({ dir: d, systemPrompt: 'short' });
    expect(fs.readFileSync(path.join(d, 'AGENTS.md'), 'utf8')).toBe('short');
    expect(fs.readdirSync(path.join(d, '.agents', 'rules'))).toEqual([]);
    expect(fs.existsSync(path.join(d, '.agents', 'AGENTS.md'))).toBe(false);
  });
});
