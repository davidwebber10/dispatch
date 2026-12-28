import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import { readHarnessSettings, updateHarnessSettings, opencodeModels, skipClaudeAgentSummaries, claudeSpinnerVerbs, defaultApprovalsOf } from './harness-settings.js';
import { OPENCODE_DEFAULT_MODELS } from '../providers/opencode.js';

function db() { const d = new Database(':memory:'); initSchema(d); return d; }

describe('harness settings — opencode model list', () => {
  it('serves the curated defaults when nothing is stored', () => {
    const d = db();
    expect(readHarnessSettings(d).opencode?.models).toBeUndefined();
    expect(opencodeModels(d)).toEqual(OPENCODE_DEFAULT_MODELS);
  });

  it('stores a replacement list, trimmed and de-duplicated by id', () => {
    const d = db();
    updateHarnessSettings(d, { opencode: { models: [
      { label: ' GLM ', model: ' openrouter/~z-ai/glm-latest ' },
      { label: 'GLM again', model: 'openrouter/~z-ai/glm-latest' },
      { label: 'Kimi', model: 'openrouter/~moonshotai/kimi-latest' },
    ] } });
    expect(opencodeModels(d)).toEqual([
      { label: 'GLM', model: 'openrouter/~z-ai/glm-latest' },
      { label: 'Kimi', model: 'openrouter/~moonshotai/kimi-latest' },
    ]);
  });

  it('drops malformed entries and never stores an empty list', () => {
    const d = db();
    updateHarnessSettings(d, { opencode: { models: [{ label: 'no id' }, { model: 'openrouter/x' }, 'junk', { label: 'ok', model: 'openrouter/y' }] } });
    expect(opencodeModels(d)).toEqual([{ label: 'ok', model: 'openrouter/y' }]);
    // An all-bad list is the same as clearing: back to the defaults.
    updateHarnessSettings(d, { opencode: { models: [{ label: 'no id' }] } });
    expect(opencodeModels(d)).toEqual(OPENCODE_DEFAULT_MODELS);
  });

  it('null clears the list back to the defaults, and leaves the other fields alone', () => {
    const d = db();
    updateHarnessSettings(d, { opencode: { defaultModel: 'openrouter/~moonshotai/kimi-latest', models: [{ label: 'Kimi', model: 'openrouter/~moonshotai/kimi-latest' }] } });
    updateHarnessSettings(d, { opencode: { models: null } });
    expect(opencodeModels(d)).toEqual(OPENCODE_DEFAULT_MODELS);
    expect(readHarnessSettings(d).opencode?.defaultModel).toBe('openrouter/~moonshotai/kimi-latest');
  });

  it('ignores a model list on any harness but opencode', () => {
    const d = db();
    updateHarnessSettings(d, { 'claude-code': { models: [{ label: 'x', model: 'y' }] } });
    expect(readHarnessSettings(d)['claude-code']).toBeUndefined();
  });

  it('every curated default is an OpenCode-namespaced OpenRouter id with a label', () => {
    for (const m of OPENCODE_DEFAULT_MODELS) {
      expect(m.model).toMatch(/^openrouter\/[^/]+\/[^/]+/);
      expect(m.label.trim().length).toBeGreaterThan(0);
    }
    const ids = OPENCODE_DEFAULT_MODELS.map((m) => m.model);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('harness settings — Claude Code agent status summaries', () => {
  it('skips them by default', () => {
    expect(skipClaudeAgentSummaries(db())).toBe(true);
  });

  it('stores an explicit off, and null clears it back to the default', () => {
    const d = db();
    updateHarnessSettings(d, { 'claude-code': { skipAgentSummaries: false } });
    expect(skipClaudeAgentSummaries(d)).toBe(false);
    updateHarnessSettings(d, { 'claude-code': { skipAgentSummaries: null } });
    expect(skipClaudeAgentSummaries(d)).toBe(true);
  });

  it('ignores a non-boolean and any harness but claude-code', () => {
    const d = db();
    updateHarnessSettings(d, { 'claude-code': { skipAgentSummaries: 'no' }, codex: { skipAgentSummaries: false } });
    expect(skipClaudeAgentSummaries(d)).toBe(true);
    expect(readHarnessSettings(d).codex).toBeUndefined();
  });
});

describe('harness settings — default auto-archive', () => {
  it('stores a per-harness deadline in ms, and null clears it', () => {
    const d = db();
    updateHarnessSettings(d, { 'claude-code': { autoArchiveMs: 86_400_000 }, codex: { autoArchiveMs: 3_600_000 } });
    expect(readHarnessSettings(d)['claude-code']?.autoArchiveMs).toBe(86_400_000);
    expect(readHarnessSettings(d).codex?.autoArchiveMs).toBe(3_600_000);
    updateHarnessSettings(d, { 'claude-code': { autoArchiveMs: null } });
    expect(readHarnessSettings(d)['claude-code']?.autoArchiveMs).toBeUndefined();
  });

  it('drops values that are not a whole number of ms between a minute and a year', () => {
    const d = db();
    for (const bad of [0, -5, 59_999, 1.5, '86400000', 366 * 86_400_000]) {
      updateHarnessSettings(d, { codex: { autoArchiveMs: bad } });
      expect(readHarnessSettings(d).codex?.autoArchiveMs).toBeUndefined();
    }
  });
});

describe('harness settings — Claude spinner words (2026-11-06)', () => {
  it('stores the words and the mode for Claude Code, and null clears them', () => {
    const d = db();
    expect(claudeSpinnerVerbs(d)).toBeUndefined();
    updateHarnessSettings(d, { 'claude-code': { spinnerVerbs: { mode: 'replace', verbs: ['Shipping', 'Tinkering'] } } });
    expect(claudeSpinnerVerbs(d)).toEqual({ mode: 'replace', verbs: ['Shipping', 'Tinkering'] });
    updateHarnessSettings(d, { 'claude-code': { spinnerVerbs: null } });
    expect(claudeSpinnerVerbs(d)).toBeUndefined();
  });

  it('cleans the list: trims, drops trailing dots, empties, duplicates and over-long words', () => {
    const d = db();
    updateHarnessSettings(d, { 'claude-code': { spinnerVerbs: { mode: 'append', verbs: ['  Shipping… ', 'shipping', '', 'Tinkering...', 'x'.repeat(41), 7] } } });
    expect(claudeSpinnerVerbs(d)).toEqual({ mode: 'append', verbs: ['Shipping', 'Tinkering'] });
  });

  it('refuses a bad mode, an empty list, and other harnesses', () => {
    const d = db();
    updateHarnessSettings(d, { 'claude-code': { spinnerVerbs: { mode: 'shuffle', verbs: ['A'] } } });
    expect(claudeSpinnerVerbs(d)).toBeUndefined();
    updateHarnessSettings(d, { 'claude-code': { spinnerVerbs: { mode: 'replace', verbs: [] } } });
    expect(claudeSpinnerVerbs(d)).toBeUndefined();
    updateHarnessSettings(d, { codex: { spinnerVerbs: { mode: 'replace', verbs: ['A'] } } });
    expect((readHarnessSettings(d).codex as Record<string, unknown> | undefined)?.spinnerVerbs).toBeUndefined();
  });
});

describe('harness settings — your own word sets (2026-11-06)', () => {
  it('stores named sets for Claude Code, cleaned; null clears them', () => {
    const d = db();
    updateHarnessSettings(d, { 'claude-code': { spinnerSets: [
      { name: ' Studio ', words: ['Mixing', 'mixing', 'Mastering…'] },
      { name: 'studio', words: ['Dup name'] },
      { name: 'Empty', words: [] },
      { name: '', words: ['No name'] },
    ] } });
    expect(readHarnessSettings(d)['claude-code']?.spinnerSets).toEqual([{ name: 'Studio', words: ['Mixing', 'Mastering'] }]);
    updateHarnessSettings(d, { 'claude-code': { spinnerSets: null } });
    expect(readHarnessSettings(d)['claude-code']?.spinnerSets).toBeUndefined();
  });
});

describe('harness settings — default approvals', () => {
  it('none is stored at first (auto mode); a choice is kept, and null clears it', () => {
    const d = db();
    expect(defaultApprovalsOf(d, 'claude-code')).toBeUndefined();
    updateHarnessSettings(d, { 'claude-code': { defaultApprovals: 'auto', defaultModel: 'opus' } });
    expect(defaultApprovalsOf(d, 'claude-code')).toBe('auto');
    updateHarnessSettings(d, { 'claude-code': { defaultApprovals: null } });
    expect(defaultApprovalsOf(d, 'claude-code')).toBeUndefined();
    expect(readHarnessSettings(d)['claude-code']?.defaultModel).toBe('opus');
  });
  it('an unknown value is not stored, and a harness with no auto mode of its own has no such setting', () => {
    const d = db();
    updateHarnessSettings(d, { 'claude-code': { defaultApprovals: 'bypass' }, codex: { defaultApprovals: 'auto' } });
    expect(defaultApprovalsOf(d, 'claude-code')).toBeUndefined();
    expect(defaultApprovalsOf(d, 'codex')).toBeUndefined();
  });
});
