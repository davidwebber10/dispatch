import { describe, it, expect } from 'vitest';
import type { UsageSummary, UsageSummaryProvider } from '../../api/types';
import { accountUsageMeta, accountUsageShort, ageLabel, META_STALE_MS, usageTone } from './accountUsageMeta';
import { ringModels } from '../layout/usageGauge';

const NOW = 1_800_000_000_000, H = 3_600_000, MIN = 60_000;
const entry = (over: Partial<UsageSummaryProvider> = {}): UsageSummaryProvider => ({ provider: 'claude-code', accountId: 'cli', asOf: NOW - 60_000,
  windows: { five_hour: { usedPercent: 41, resetsAt: NOW + H }, seven_day: { usedPercent: 59, resetsAt: NOW + 24 * H } }, ...over });
const sum = (...providers: UsageSummaryProvider[]): UsageSummary => ({ warnPercent: 80, providers, paused: [] });
const meta = (s: UsageSummary | null, over = {}) => accountUsageMeta({ summary: s, type: 'claude-code', accountId: 'cli', signedOut: false, model: null, now: NOW, ...over });

describe('accountUsageMeta', () => {
  it('has the values of the spec', () => {
    expect(META_STALE_MS).toBe(15 * 60_000);
  });

  it('two windows', () => {
    expect(meta(sum(entry()))).toEqual({ text: '5h 41% · wk 59%', tone: 'warn' }); // 59% is yellow on the Usage card at warnPercent 80 (W2)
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

  // Final review W2 (4.22.0): the Usage card's rule (ringTone): yellow from 30 points under the warning, red from it.
  it('tone', () => {
    const at = (v: number) => meta(sum(entry({ windows: { five_hour: { usedPercent: v, resetsAt: NOW + H } } })))?.tone;
    expect([49, 50, 79, 80, 95].map(at)).toEqual(['normal', 'warn', 'warn', 'danger', 'danger']);
  });

  // Final review W2 (4.22.0): at 85% the Usage card was red and the New Thread window yellow. One rule now.
  it('the same tone as the Usage card, for the same account at the same moment', () => {
    const CARD = { green: 'normal', yellow: 'warn', red: 'danger' } as const;
    for (const warn of [80, 60]) {
      for (const v of [79, 80, 84, 85, 90, 95, 100]) {
        const s = { ...sum(entry({ windows: { seven_day: { usedPercent: v, resetsAt: NOW + 24 * H } } })), warnPercent: warn };
        const card = ringModels(s, NOW)[0].main.tone;
        expect([warn, v, meta(s)?.tone], 'full').toEqual([warn, v, CARD[card]]);
        expect([warn, v, accountUsageShort({ summary: s, type: 'claude-code', accountId: 'cli', signedOut: false, model: null, now: NOW })?.tone], 'short').toEqual([warn, v, CARD[card]]);
        expect(meta(s)?.tone).toBe(usageTone(v, warn));
      }
    }
  });

  it("a model's window", () => {
    const e = entry({ windows: { ...entry().windows, seven_day_fable: { usedPercent: 96, resetsAt: NOW + 24 * H } } });
    expect(meta(sum(e), { model: 'fable' })).toEqual({ text: '5h 41% · wk 59% · Fable 96%', tone: 'danger' });
    expect(meta(sum(e), { model: 'opus' })).toEqual({ text: '5h 41% · wk 59%', tone: 'warn' }); // 59% is yellow on the Usage card at warnPercent 80 (W2)
  });

  it('Review Focus 4: clock', () => {
    expect(meta(sum(entry({ asOf: NOW + 20 * MIN })))?.text).toBe('5h 41% · wk 59%');
  });

  // Final review W1 (4.22.0): the closed Account control is about 124 px wide inside; the full text cut there.
  it('a model window that is the peak is always named, so the closed short form is in the full text', () => {
    const e = entry({ windows: { ...entry().windows, seven_day_fable: { usedPercent: 62, resetsAt: NOW + 24 * H } } });
    expect(meta(sum(e), { model: 'fable' })?.text).toBe('5h 41% · wk 59% · Fable 62%');
  });

  it('Review Focus 4: older daemon', () => {
    const e = entry();
    delete e.accountId;
    expect('accountId' in e).toBe(false);
    expect(meta(sum(e))?.text).toBe('5h 41% · wk 59%');
  });
});

// Final review W1 (4.22.0): the closed Account control shows only the window that decides the tone.
describe('accountUsageShort', () => {
  const short = (s: UsageSummary | null, over = {}) => accountUsageShort({ summary: s, type: 'claude-code', accountId: 'cli', signedOut: false, model: null, now: NOW, ...over });
  const both = (s: UsageSummary | null, over = {}) => ({ short: short(s, over), full: meta(s, over) });

  it('two windows: the higher one, in the tone of the full text', () => {
    const { short: s, full } = both(sum(entry()));
    expect(s).toEqual({ text: 'wk 59%', tone: full!.tone });
    const hot = entry({ windows: { five_hour: { usedPercent: 96, resetsAt: NOW + H }, seven_day: { usedPercent: 59, resetsAt: NOW + 24 * H } } });
    expect(short(sum(hot))).toEqual({ text: '5h 96%', tone: meta(sum(hot))!.tone });
  });

  it('one window', () => {
    const e = entry({ provider: 'antigravity', windows: { seven_day: { usedPercent: 3, resetsAt: NOW + H } } });
    expect(short(sum(e), { type: 'antigravity' })?.text).toBe('wk 3%');
    expect(short(sum(entry({ windows: { five_hour: { usedPercent: 41, resetsAt: NOW + H } } })))?.text).toBe('5h 41%');
  });

  // W1 follow-up: the closed control drops the word "credits" so the account name stays readable.
  it('credits: the balance without the word, or the credits percent', () => {
    const e = entry({ provider: 'codex', windows: { credits: { usedPercent: 12, resetsAt: NOW + H } }, creditBalance: { balance: 83273, unlimited: false } });
    expect(short(sum(e), { type: 'codex' })).toEqual({ text: '83,273 cr', tone: meta(sum(e), { type: 'codex' })!.tone });
    expect(meta(sum(e), { type: 'codex' })?.text).toBe('83,273 credits');
    const small = entry({ provider: 'codex', windows: {}, creditBalance: { balance: 9999, unlimited: false } });
    expect(short(sum(small), { type: 'codex' })?.text).toBe('9,999 cr');
    const unl = entry({ provider: 'codex', windows: {}, creditBalance: { balance: 0, unlimited: true } });
    expect(short(sum(unl), { type: 'codex' })?.text).toBe('Unlimited');
    expect(meta(sum(unl), { type: 'codex' })?.text).toBe('Unlimited credits');
    const f = entry({ provider: 'codex', windows: { credits: { usedPercent: 12, resetsAt: NOW + H } } });
    expect(short(sum(f), { type: 'codex' })?.text).toBe('credits 12%');
  });

  it("a model's window that is the peak", () => {
    const e = entry({ windows: { ...entry().windows, seven_day_fable: { usedPercent: 96, resetsAt: NOW + 24 * H } } });
    expect(both(sum(e), { model: 'fable' })).toEqual({ short: { text: 'Fable 96%', tone: 'danger' }, full: { text: '5h 41% · wk 59% · Fable 96%', tone: 'danger' } });
    expect(short(sum(e), { model: 'opus' })?.text).toBe('wk 59%');
    const low = entry({ windows: { ...entry().windows, seven_day_fable: { usedPercent: 62, resetsAt: NOW + 24 * H } } });
    expect(short(sum(low), { model: 'fable' })?.text).toBe('Fable 62%');
  });

  it('stale data: no age', () => {
    expect(short(sum(entry({ asOf: NOW - 2 * H })))).toEqual({ text: 'wk 59%', tone: meta(sum(entry({ asOf: NOW - 2 * H })))!.tone });
    const e = entry({ provider: 'codex', asOf: NOW - 2 * H, windows: { credits: { usedPercent: 12, resetsAt: NOW + H } }, creditBalance: { balance: 83273, unlimited: false } });
    expect(short(sum(e), { type: 'codex' })?.text).toBe('83,273 cr');
  });

  it('no data', () => {
    expect(short(null)).toBeNull();
    expect(short(sum(entry()), { accountId: 'acc-2' })).toBeNull();
    expect(short(sum(entry({ windows: { five_hour: { usedPercent: 41, resetsAt: NOW - 1 } } })))).toBeNull();
  });

  it('a signed-out account', () => {
    expect(short(sum(entry()), { signedOut: true })).toEqual({ text: 'sign in', tone: 'normal' });
  });
});
