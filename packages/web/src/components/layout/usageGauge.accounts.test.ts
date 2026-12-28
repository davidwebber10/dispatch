// Pauses per account and the chip that follows the default account (plan 2026-12-21, 3.3 and 3.4; N42 B, N52 A).
import { describe, it, expect } from 'vitest';
import { chipModel, chipRings, chipTone, ringModels, usageTables, activePaused, bannerText, pausedKey, entryPlan } from './usageGauge';
import type { UsageSummary, UsageSummaryProvider, UsagePausedGroup } from '../../api/types';

const NOW = Date.UTC(2026, 11, 21, 17, 0);
const H = 3600_000;
const team = (five: number, week: number, o: Partial<UsageSummaryProvider> = {}): UsageSummaryProvider => ({
  provider: 'claude-code', accountId: 'cli', label: 'Team', plan: 'Team', asOf: NOW - 60_000,
  windows: { five_hour: { usedPercent: five, resetsAt: NOW + 2 * H }, seven_day: { usedPercent: week, resetsAt: NOW + 72 * H } }, ...o,
});
// An Ultra account names no 5-hour window.
const ultra = (week: number, o: Partial<UsageSummaryProvider> = {}): UsageSummaryProvider => ({
  provider: 'claude-code', accountId: 'u1', label: 'Personal Ultra', plan: 'Ultra', asOf: NOW - 60_000,
  windows: { seven_day: { usedPercent: week, resetsAt: NOW + 72 * H } }, ...o,
});
const emptyDefault = (accountId: string, label: string): UsageSummaryProvider => ({ provider: 'claude-code', accountId, label, asOf: 0, windows: {}, isDefault: true });
const pause = (o: Partial<UsagePausedGroup> = {}): UsagePausedGroup => ({
  provider: 'claude-code', accountId: 'cli', label: 'Team', kind: 'session', earliestResetsAt: NOW + H, threads: 2, capped: 0, chat: false,
  firstTerminalId: 't', firstSessionId: 's', episodeStartedAt: NOW - H, latestStartedAt: NOW - H, activeUntil: NOW + H, ...o,
});
const sum = (providers: UsageSummaryProvider[], paused: UsagePausedGroup[] = []): UsageSummary => ({ warnPercent: 80, providers, paused });

describe('a pause reddens only its own account', () => {
  it('activePaused keys each group by account; null is the no-account group; an older daemon pauses the tool', () => {
    const s = sum([team(10, 20)], [pause(), pause({ accountId: null, label: null }), pause({ provider: 'codex', accountId: undefined, label: undefined })]);
    expect([...activePaused(s, NOW)].sort()).toEqual(['claude-code|', 'claude-code|cli', 'codex|*']);
    expect(pausedKey({ provider: 'claude-code', accountId: 'u1' })).toBe('claude-code|u1');
  });

  it('chipRings: the Team pause reddens Team, not Personal Ultra', () => {
    const rings = chipRings(sum([team(99, 50, { isDefault: true }), ultra(30)], [pause()]), NOW);
    expect(rings.map((r) => [r.accountId, r.tone, r.paused])).toEqual([['cli', 'red', true], ['u1', 'green', false]]);
  });

  it('a pause with no account reddens no ring and adds none', () => {
    const rings = chipRings(sum([team(10, 20, { isDefault: true }), ultra(30)], [pause({ accountId: null, label: null })]), NOW);
    expect(rings.map((r) => [r.accountId, r.tone])).toEqual([['cli', 'green'], ['u1', 'green']]);
  });

  it('a paused account with no figures gets its own red ring, keyed by that account', () => {
    const rings = chipRings(sum([team(10, 20, { isDefault: true })], [pause({ accountId: 'u1', label: 'Personal Ultra' })]), NOW);
    expect(rings.map((r) => [r.accountId, r.tone, r.name])).toEqual([['cli', 'green', 'Claude'], ['u1', 'red', 'Claude · Personal Ultra']]);
  });

  it('an older daemon\'s group (no account) reddens every ring of the tool', () => {
    const rings = chipRings(sum([team(10, 20), ultra(30)], [pause({ accountId: undefined, label: undefined })]), NOW);
    expect(rings.map((r) => r.tone)).toEqual(['red', 'red']);
  });

  it('ringModels and usageTables mark only the paused account', () => {
    const s = sum([team(99, 50, { isDefault: true }), ultra(30)], [pause()]);
    expect(ringModels(s, NOW, 'UTC').map((m) => [m.accountId, m.paused])).toEqual([['cli', true], ['u1', false]]);
    const tables = usageTables(s, NOW, 'UTC');
    expect(tables[0].rows.find((r) => r.label.startsWith('Session'))?.tone).toBe('red');
    expect(usageTables(sum([team(10, 20), ultra(95)], [pause()]), NOW, 'UTC')[1].rows[0].tone).toBe('amber');
  });
});

describe('the chip follows the default account (N42 B)', () => {
  it('the default\'s figures drive the chip, not the worst account', () => {
    const m = chipModel(sum([team(95, 50), ultra(30, { isDefault: true })]), NOW)!;
    expect(m).toMatchObject({ tone: 'normal', week: '30', five: null });
    expect(m.title).toBe('Claude usage, Weekly 30%'); // no 5-hour line: Ultra has no such window
  });

  it('a paused account that is not the default leaves the chip\'s tone alone; its ring is still red', () => {
    const s = sum([team(99, 50), ultra(30, { isDefault: true })], [pause()]);
    expect(chipModel(s, NOW)!.tone).toBe('normal');
    const rings = chipRings(s, NOW);
    expect(chipTone(rings, 80)).toBe('normal');
    expect(rings.find((r) => r.accountId === 'cli')!.tone).toBe('red');
  });

  it('a paused default turns the chip red', () => {
    const s = sum([team(99, 50, { isDefault: true }), ultra(30)], [pause()]);
    expect(chipModel(s, NOW)!.tone).toBe('red');
    expect(chipTone(chipRings(s, NOW), 80)).toBe('red');
  });

  it('with no isDefault (an older daemon) the worst entry drives the chip', () => {
    const s = sum([team(95, 50), ultra(30)]);
    expect(chipModel(s, NOW)).toMatchObject({ tone: 'amber', five: '95' });
    expect(chipTone(chipRings(s, NOW), 80)).toBe('amber');
  });
});

describe('a default with no figures is a neutral dash (N52 A)', () => {
  const s = sum([team(99, 50), emptyDefault('u1', 'Personal Ultra')], [pause()]);

  it('the chip shows dashes, not red, and is not stale', () => {
    expect(chipModel(s, NOW)).toMatchObject({ tone: 'normal', five: '–', week: '–', peak: '–', stale: false });
  });

  it('a neutral ring with no number for the default; the paused Team ring stays red; the tone is normal', () => {
    const rings = chipRings(s, NOW);
    expect(rings.map((r) => [r.accountId, r.tone, r.used])).toEqual([['cli', 'red', 99], ['u1', 'neutral', null]]);
    expect(chipTone(rings, 80)).toBe('normal');
  });

  it('the card and the table say no figures yet', () => {
    const card = ringModels(s, NOW, 'UTC').find((m) => m.accountId === 'u1')!;
    expect(card.main.label).toBe('no figures yet');
    expect(card.asOf).toBe('no figures yet');
    expect(card.stale).toBe(false);
    const table = usageTables(s, NOW, 'UTC').find((t) => t.accountId === 'u1')!;
    expect(table.asOf).toBe('No figures yet');
    expect(table.rows).toEqual([]);
  });
});

describe('the banner names the account when the tool has more than one', () => {
  it('one line per account, and one for the threads with no account', () => {
    const s = sum([team(10, 20), ultra(30)], [pause(), pause({ accountId: 'u1', label: 'Personal Ultra', threads: 1 }), pause({ accountId: null, label: null, threads: 1 })]);
    expect(s.paused.map((g) => bannerText(g, NOW, 'UTC', s))).toEqual([
      'Claude · Team agents paused: session limit, resumes 6:00 PM (2 threads)',
      'Claude · Personal Ultra agents paused: session limit, resumes 6:00 PM (1 thread)',
      'Claude (no account) agents paused: session limit, resumes 6:00 PM (1 thread)',
    ]);
  });

  it('one account: the tool alone', () => {
    const s = sum([team(10, 20)], [pause()]);
    expect(bannerText(s.paused[0], NOW, 'UTC', s)).toBe('Claude agents paused: session limit, resumes 6:00 PM (2 threads)');
  });
});

describe('the plan is not shown twice (plan 2026-12-21, 3.1)', () => {
  it('a CLI login named by its plan beside another account shows no plan pill; one account keeps it', () => {
    const t = team(10, 20);
    const s = sum([t, ultra(30)]);
    expect(entryPlan(t, s.providers)).toBeUndefined();
    expect(entryPlan(s.providers[1], s.providers)).toBe('Ultra');
    expect(ringModels(s, NOW, 'UTC').map((m) => m.plan)).toEqual([undefined, 'Ultra']);
    expect(usageTables(s, NOW, 'UTC').map((m) => m.plan)).toEqual([undefined, 'Ultra']);
    // One account: the name is the tool alone, so the plan is the only place it shows.
    expect(entryPlan(t, [t])).toBe('Team');
  });
});
