import { describe, it, expect } from 'vitest';
import type { UsageSummary, UsageSummaryProvider } from '../../api/types';
import { accountUsageMeta, ageLabel, META_STALE_MS, META_DANGER_PERCENT } from './accountUsageMeta';

const NOW = 1_800_000_000_000, H = 3_600_000, MIN = 60_000;
const entry = (over: Partial<UsageSummaryProvider> = {}): UsageSummaryProvider => ({ provider: 'claude-code', accountId: 'cli', asOf: NOW - 60_000,
  windows: { five_hour: { usedPercent: 41, resetsAt: NOW + H }, seven_day: { usedPercent: 59, resetsAt: NOW + 24 * H } }, ...over });
const sum = (...providers: UsageSummaryProvider[]): UsageSummary => ({ warnPercent: 80, providers, paused: [] });
const meta = (s: UsageSummary | null, over = {}) => accountUsageMeta({ summary: s, type: 'claude-code', accountId: 'cli', signedOut: false, model: null, now: NOW, ...over });

describe('accountUsageMeta', () => {
  it('has the values of the spec', () => {
    expect(META_STALE_MS).toBe(15 * 60_000);
    expect(META_DANGER_PERCENT).toBe(95);
  });

  it('two windows', () => {
    expect(meta(sum(entry()))).toEqual({ text: '5h 41% · wk 59%', tone: 'normal' });
  });

  it('one window', () => {
    const e = entry({ provider: 'antigravity', windows: { seven_day: { usedPercent: 3, resetsAt: NOW + H } } });
    expect(meta(sum(e), { type: 'antigravity' })?.text).toBe('wk 3%');
  });

  it('Codex Business balance', () => {
    const e = entry({ provider: 'codex', windows: { credits: { usedPercent: 12, resetsAt: NOW + H } }, creditBalance: { balance: 83273, unlimited: false } });
    expect(meta(sum(e), { type: 'codex' })?.text).toBe('83,273 credits');
  });

  it('credits with no balance', () => {
    const e = entry({ provider: 'codex', windows: { credits: { usedPercent: 12, resetsAt: NOW + H } } });
    expect(meta(sum(e), { type: 'codex' })?.text).toBe('credits 12%');
  });

  it('not signed in', () => {
    expect(meta(sum(entry()), { signedOut: true })).toEqual({ text: 'sign in', tone: 'normal' });
  });

  it('nothing to show', () => {
    expect(meta(null)).toBeNull();
    expect(meta(sum(entry()), { accountId: 'acc-2' })).toBeNull();
    expect(meta(sum(entry({ windows: { five_hour: { usedPercent: 41, resetsAt: NOW - 1 } } })))).toBeNull();
  });

  it('a window past its reset', () => {
    const e = entry({ windows: { five_hour: { usedPercent: 41, resetsAt: NOW - 1 }, seven_day: { usedPercent: 59, resetsAt: NOW + 24 * H } } });
    expect(meta(sum(e))?.text).toBe('wk 59%');
  });

  it('age', () => {
    expect(meta(sum(entry({ asOf: NOW - 15 * MIN })))?.text).toBe('5h 41% · wk 59%');
    expect(meta(sum(entry({ asOf: NOW - 16 * MIN })))?.text).toBe('5h 41% · wk 59% · 16 min ago');
    expect(meta(sum(entry({ asOf: NOW - 2 * H })))?.text).toBe('5h 41% · wk 59% · 2 h ago');
    expect(meta(sum(entry({ asOf: NOW - 72 * H })))?.text).toBe('5h 41% · wk 59% · 3 d ago');
  });

  it('ageLabel', () => {
    expect(ageLabel(16 * MIN)).toBe('16 min ago');
    expect(ageLabel(2 * H)).toBe('2 h ago');
    expect(ageLabel(72 * H)).toBe('3 d ago');
  });

  it('tone', () => {
    const at = (v: number) => meta(sum(entry({ windows: { five_hour: { usedPercent: v, resetsAt: NOW + H } } })))?.tone;
    expect([79, 80, 94, 95].map(at)).toEqual(['normal', 'warn', 'warn', 'danger']);
  });

  it("a model's window", () => {
    const e = entry({ windows: { ...entry().windows, seven_day_fable: { usedPercent: 96, resetsAt: NOW + 24 * H } } });
    expect(meta(sum(e), { model: 'fable' })).toEqual({ text: '5h 41% · wk 59% · Fable 96%', tone: 'danger' });
    expect(meta(sum(e), { model: 'opus' })).toEqual({ text: '5h 41% · wk 59%', tone: 'normal' });
  });

  it('Review Focus 4: clock', () => {
    expect(meta(sum(entry({ asOf: NOW + 20 * MIN })))?.text).toBe('5h 41% · wk 59%');
  });

  it('Review Focus 4: older daemon', () => {
    const e = entry();
    delete e.accountId;
    expect('accountId' in e).toBe(false);
    expect(meta(sum(e))?.text).toBe('5h 41% · wk 59%');
  });
});
