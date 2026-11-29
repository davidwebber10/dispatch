process.env.TZ = 'UTC';

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as usageDb from '../db/usage.js';
import * as pluginData from '../db/plugin-data.js';
import { summary } from './queries.js';
import * as surfaces from './surfaces.js';

/** Chat, voice and plugin assist write ONE closed turn each to the ledger (analytics/surfaces.ts). */
const AT = '2026-11-28T12:00:00.000Z';
const rows = (d: Database.Database) => d.prepare('SELECT * FROM usage_turns ORDER BY started_at, rowid').all() as any[];
const facts = (d: Database.Database) => d.prepare('SELECT kind, model, input_tokens, output_tokens, cache_read_tokens, cache_create_tokens, reported_cost_usd, coverage FROM usage_facts ORDER BY rowid').all() as any[];

describe('recordSurfaceTurn', () => {
  let d: Database.Database;
  let warned: string[];
  const record = (over: Record<string, unknown> = {}): boolean => surfaces.recordSurfaceTurn?.(d, {
    surface: 'chat', terminalId: 'chat', provider: 'claude-code', model: 'claude-opus-5', endedAt: AT, durationMs: 4000,
    tokens: { input: 5, output: 7, cacheRead: 90, cacheCreate: 3 }, ...over,
  } as any) as boolean;
  beforeEach(() => {
    d = new Database(':memory:'); initSchema(d);
    warned = [];
    vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { warned.push(a.map(String).join(' ')); });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('writes one closed turn with its surface, tokens, model and duration, and leaves no open turn', () => {
    expect(record({ role: 'summary', accountId: 'work', fast: true })).toBe(true);
    expect(rows(d)).toHaveLength(1);
    expect(rows(d)[0]).toMatchObject({
      surface: 'chat', terminal_id: 'chat', project_id: '', provider: 'claude-code', model: 'claude-opus-5', role: 'summary', account_id: 'work', fast: 1,
      started_at: '2026-11-28T11:59:56.000Z', ended_at: AT, outcome: 'idle', duration_ms: 4000,
      input_tokens: 5, output_tokens: 7, cache_read_tokens: 90, cache_create_tokens: 3, messages: 1, tool_calls: 0,
      telemetry_version: 1, transport: 'structured', coverage: 'reported', reported_cost_usd: null,
    });
    expect(facts(d)).toEqual([{ kind: 'usage', model: 'claude-opus-5', input_tokens: 5, output_tokens: 7, cache_read_tokens: 90, cache_create_tokens: 3, reported_cost_usd: null, coverage: 'reported' }]);
    expect(usageDb.findOpenTurn(d, 'chat')).toBeNull();
  });

  it('reported dollars are a cost fact, and the cost of the summary takes them and estimates nothing for that turn', () => {
    record({ surface: 'voice', terminalId: 'voice', provider: 'openai', model: 'gpt-realtime-2.1', reportedCostUsd: 0.42, durationMs: 90_000 });
    expect(facts(d).map((f) => [f.kind, f.reported_cost_usd])).toEqual([['usage', null], ['cost', 0.42]]);
    expect(rows(d)[0]).toMatchObject({ surface: 'voice', reported_cost_usd: 0.42, cost_usd: 0.42, messages: 1, duration_ms: 90_000 });
    expect(summary(d, { surface: 'voice' })).toMatchObject({ turns: 1, threads: 0, reportedCostUsd: 0.42, costUsd: 0.42, costEstimatedUsd: 0 });
    expect(summary(d, { surface: 'all' })).toMatchObject({ turns: 1, threads: 0, reportedCostUsd: 0.42, costUsd: 0.42, costEstimatedUsd: 0 });
    // A voice session is not a thread turn: a summary with no surface does not count it, and bySurface shows it.
    expect(summary(d, {})).toMatchObject({ turns: 0, reportedCostUsd: null, costUsd: 0, bySurface: { voice: { turns: 1, costUsd: 0.42 } } });
  });

  it('a turn with no reported dollars has no cost fact, and its cost is the list price estimate', () => {
    record({ tokens: { input: 1_000_000, output: 0, cacheRead: 0, cacheCreate: 0 }, reportedCostUsd: null });
    expect(facts(d).map((f) => f.kind)).toEqual(['usage']);
    const s = summary(d, { surface: 'all' });
    expect(s.reportedCostUsd).toBeNull();
    expect(s.costUsd).toBeGreaterThan(0);
    expect(s.costUsd).toBe(s.costEstimatedUsd);
  });

  it('one event is written one time: a second call with the same key writes nothing', () => {
    expect(record({ key: 'event-1' })).toBe(true);
    expect(record({ key: 'event-1' })).toBe(false);
    expect(record({ key: 'event-2' })).toBe(true);
    expect(record()).toBe(true); expect(record()).toBe(true); // no key: each call is its own event
    expect(rows(d)).toHaveLength(4);
    expect(rows(d).reduce((n, r) => n + r.input_tokens, 0)).toBe(20);
  });

  it('a failed event has outcome error, and partial coverage is kept', () => {
    record({ outcome: 'error', coverage: 'partial', tokens: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 } });
    expect(rows(d)[0]).toMatchObject({ outcome: 'error', coverage: 'partial', messages: 1 });
  });

  it('never throws into its caller: a ledger that cannot be written gives false and a warning', () => {
    d.exec('DROP TABLE usage_facts');
    expect(() => record()).not.toThrow();
    expect(record()).toBe(false);
    expect(rows(d)).toEqual([]); // the turn row is rolled back with its fact: nothing half written, nothing left open
    expect(warned.some((w) => /usage/i.test(w))).toBe(true);
    const closed = new Database(':memory:'); closed.close();
    expect(() => surfaces.recordSurfaceTurn(closed, { surface: 'chat', terminalId: 'chat', provider: 'claude-code', model: '', endedAt: AT, durationMs: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 } })).not.toThrow();
  });

  it('figures that are not numbers of tokens or dollars are stored as zero or as no cost, never as a failure', () => {
    expect(record({ tokens: { input: NaN, output: -5, cacheRead: Infinity, cacheCreate: 2 }, reportedCostUsd: -1, durationMs: NaN })).toBe(true);
    expect(rows(d)[0]).toMatchObject({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_create_tokens: 2, reported_cost_usd: null, duration_ms: 0 });
  });
});

describe('a plugin assist call in the ledger', () => {
  let d: Database.Database;
  beforeEach(() => { d = new Database(':memory:'); initSchema(d); });
  const call = (over: Partial<pluginData.AssistRecord> = {}) => pluginData.recordAssist(d, 'coach', {
    at: AT, model: 'claude-opus-5', harness: 'claude', accountId: 'work', inputTokens: 100, outputTokens: 20, cacheReadTokens: 4000, cacheCreateTokens: 50,
    costUsd: 0.25, ms: 300, ok: true, ...over,
  });

  it('one call is one closed assist turn with the provider, model, account and tokens, and its reported dollars', () => {
    call();
    expect((d.prepare('SELECT COUNT(*) AS n FROM plugin_assist').get() as any).n).toBe(1);
    expect(rows(d)).toHaveLength(1);
    expect(rows(d)[0]).toMatchObject({
      surface: 'assist', terminal_id: 'assist:coach', project_id: '', provider: 'claude-code', model: 'claude-opus-5', account_id: 'work',
      input_tokens: 100, output_tokens: 20, cache_read_tokens: 4000, cache_create_tokens: 50, reported_cost_usd: 0.25,
      ended_at: AT, started_at: '2026-11-28T11:59:59.700Z', duration_ms: 300, outcome: 'idle', messages: 1,
    });
  });

  it('dollars that the daemon estimated are not reported dollars', () => {
    call({ harness: 'openrouter', model: 'mystery-1', accountId: 'openrouter', costUsd: 0.5, costEstimated: true });
    call({ costUsd: 0.01, costReported: false } as any); // the route priced it from the tokens: an estimate too
    call({ costUsd: null });
    expect(rows(d).map((r) => [r.provider, r.reported_cost_usd])).toEqual([['openrouter', null], ['claude-code', null], ['claude-code', null]]);
    expect((d.prepare("SELECT COUNT(*) AS n FROM usage_facts WHERE kind='cost'").get() as any).n).toBe(0);
  });

  it('a failed call is a turn with outcome error; Codex and an unnamed harness keep a provider', () => {
    call({ ok: false, harness: 'codex', model: 'gpt-5.6-sol', accountId: null, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, costUsd: null });
    call({ ok: false, harness: '', model: '', accountId: null, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, costUsd: null });
    expect(rows(d).map((r) => [r.provider, r.outcome, r.account_id, r.input_tokens])).toEqual([['codex', 'error', '', 0], ['unknown', 'error', '', 0]]);
  });

  it('a ledger that cannot be written does not stop the meter row', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    d.exec('DROP TABLE usage_facts');
    expect(() => call()).not.toThrow();
    expect((d.prepare('SELECT COUNT(*) AS n FROM plugin_assist').get() as any).n).toBe(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
