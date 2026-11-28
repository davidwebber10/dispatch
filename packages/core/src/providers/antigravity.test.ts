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

  it('places a gemini model id on antigravity', () => {
    expect(nonClaudeModelHarness('Gemini-4-Neon-High')).toBe('antigravity');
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

  it('removes the files of an earlier start', () => {
    const d = dir();
    writeAntigravityHome({ dir: d, systemPrompt: 'x', mcpServers: { a: { command: 'a' } } });
    writeAntigravityHome({ dir: d });
    expect(fs.existsSync(path.join(d, 'AGENTS.md'))).toBe(false);
    expect(fs.existsSync(path.join(d, '.agents', 'mcp_config.json'))).toBe(false);
  });

  it('splits a long prompt into two files under the CLI limit', () => {
    const long = `${'é'.repeat(100)}\n`.repeat(200);
    const parts = splitRules(long);
    expect(parts).toHaveLength(2);
    expect(parts.every((p) => Buffer.byteLength(p) <= RULES_FILE_MAX_BYTES)).toBe(true);
    expect(long.startsWith(parts.join(''))).toBe(true);
    expect(parts.join('')).not.toContain('�');
  });
});
