import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as appState from '../db/app-state.js';
import { get, set, sanitize, sanitizeWarn, KEY, DEFAULTS } from './gauge-settings.js';

let db: Database.Database;
beforeEach(() => { db = new Database(':memory:'); initSchema(db); });

describe('gauge settings', () => {
  it('defaults to 80 percent with the push on', () => {
    expect(get(db)).toEqual({ warnPercent: 80, pushOnWarn: true, notificationText: true, browserChatReplies: true, browserInboxItems: true, chatReportAlerts: true });
    expect(DEFAULTS).toEqual({ warnPercent: 80, pushOnWarn: true, notificationText: true, browserChatReplies: true, browserInboxItems: true, chatReportAlerts: true });
  });

  it('rounds, then clamps the threshold to 50..99', () => {
    expect(sanitizeWarn(85.4)).toBe(85);
    expect(sanitizeWarn(85.5)).toBe(86);
    expect(sanitizeWarn(30)).toBe(50);
    expect(sanitizeWarn(120)).toBe(99);
    expect(sanitizeWarn(50)).toBe(50);
    expect(sanitizeWarn(99)).toBe(99);
  });

  it('rejects anything that is not a finite number', () => {
    for (const v of ['85', null, undefined, NaN, Infinity, {}, true]) expect(sanitizeWarn(v)).toBeNull();
  });

  it('stores a patch and keeps the other field', () => {
    expect(set(db, { warnPercent: 90 })).toEqual({ warnPercent: 90, pushOnWarn: true, notificationText: true, browserChatReplies: true, browserInboxItems: true, chatReportAlerts: true });
    expect(set(db, { pushOnWarn: false })).toEqual({ warnPercent: 90, pushOnWarn: false, notificationText: true, browserChatReplies: true, browserInboxItems: true, chatReportAlerts: true });
    expect(set(db, { notificationText: false, browserChatReplies: true, browserInboxItems: true })).toEqual({ warnPercent: 90, pushOnWarn: false, notificationText: false, browserChatReplies: true, browserInboxItems: true, chatReportAlerts: true });
    expect(get(db)).toEqual({ warnPercent: 90, pushOnWarn: false, notificationText: false, browserChatReplies: true, browserInboxItems: true, chatReportAlerts: true });
  });

  it('falls back to the defaults on a corrupt blob', () => {
    appState.set(db, KEY, '{not json');
    expect(get(db)).toEqual(DEFAULTS);
    appState.set(db, KEY, JSON.stringify({ warnPercent: 'x', pushOnWarn: 'yes' }));
    expect(get(db)).toEqual(DEFAULTS);
    expect(sanitize(null)).toEqual(DEFAULTS);
  });

  it('the browser switches are false only when the blob says false (final review D1)', () => {
    expect(sanitize({ warnPercent: 80 })).toMatchObject({ browserChatReplies: true, browserInboxItems: true });
    expect(sanitize({ browserChatReplies: false, browserInboxItems: 'no' })).toMatchObject({ browserChatReplies: false, browserInboxItems: true });
  });

  it('chatReportAlerts is false only when the blob says false: a missing or a bad value keeps the alerts on', () => {
    expect(sanitize({ warnPercent: 80 }).chatReportAlerts).toBe(true);
    for (const v of [null, 0, 'false', 'no', {}]) expect(sanitize({ chatReportAlerts: v }).chatReportAlerts).toBe(true);
    expect(sanitize({ chatReportAlerts: false }).chatReportAlerts).toBe(false);
    expect(set(db, { chatReportAlerts: false })).toEqual({ ...DEFAULTS, chatReportAlerts: false });
    expect(set(db, { browserChatReplies: false })).toMatchObject({ chatReportAlerts: false, browserChatReplies: false });
  });

  it('notificationText is false only when the blob says false (a blob from before 4.22.0 keeps the text on)', () => {
    expect(sanitize({ warnPercent: 80, pushOnWarn: true }).notificationText).toBe(true);
    expect(sanitize({ notificationText: 'no' }).notificationText).toBe(true);
    expect(sanitize({ notificationText: false, browserChatReplies: true, browserInboxItems: true }).notificationText).toBe(false);
  });
});
