// Review B2(c): the limits of the Inbox sender and the daemon-wide limit of notify and Inbox notifications.
import { describe, expect, it } from 'vitest';
import { createNoticeLimits, DAEMON_NOTICE_LIMIT, INBOX_SOURCE_LIMIT, NOTICE_WINDOW_MS, THREAD_NOTICE_LIMIT } from './notice-limits.js';

const HOUR = 3_600_000;

function make(start = 10 * HOUR) {
  let now = start;
  const lines: string[] = [];
  const limits = createNoticeLimits({ now: () => now, log: (l) => lines.push(l) });
  return { limits, lines, tick: (ms: number) => { now += ms; }, at: () => now };
}

describe('notice limits', () => {
  it('the values', () => {
    expect([INBOX_SOURCE_LIMIT, DAEMON_NOTICE_LIMIT, NOTICE_WINDOW_MS]).toEqual([12, 60, HOUR]);
  });

  it('an Inbox source gets 12 in a rolling hour, and a place is free again after the hour', () => {
    const { limits, tick } = make();
    for (let k = 0; k < 12; k++) { expect(limits.allowInbox('thread:t1')).toBe(true); tick(60_000); }
    expect(limits.allowInbox('thread:t1')).toBe(false);
    expect(limits.allowInbox('thread:t2')).toBe(true);
    expect(limits.allowInbox('plugin:p1')).toBe(true);
    tick(HOUR - 12 * 60_000 + 1);
    expect(limits.allowInbox('thread:t1')).toBe(true);
  });

  it('a thread has one budget of 6 in a rolling hour (security review S3); a refusal counts nothing', () => {
    const { limits, tick } = make();
    expect(THREAD_NOTICE_LIMIT).toBe(6);
    for (let k = 0; k < 6; k++) { expect(limits.allowThread('t1')).toBe('ok'); tick(60_000); }
    expect(limits.allowThread('t1')).toBe('thread');
    expect(limits.allowThread('t2')).toBe('ok');
    tick(HOUR - 6 * 60_000 + 1);
    expect(limits.allowThread('t1')).toBe('ok');
    for (let k = 0; k < DAEMON_NOTICE_LIMIT; k++) limits.allowInbox(`plugin:p${k}`);
    expect(limits.allowThread('t3')).toBe('daemon');
  });

  it('one daemon-wide limit covers notices and Inbox items together: 60 in a rolling hour', () => {
    const { limits, tick } = make();
    for (let k = 0; k < 30; k++) expect(limits.allowNotice()).toBe(true);
    for (let k = 0; k < 30; k++) expect(limits.allowInbox(`thread:s${k}`)).toBe(true);
    expect(limits.allowNotice()).toBe(false);
    expect(limits.allowInbox('thread:fresh')).toBe(false);
    tick(HOUR + 1);
    expect(limits.allowNotice()).toBe(true);
    expect(limits.allowInbox('thread:fresh')).toBe(true);
  });

  it('a dropped Inbox item does not use a place of the daemon-wide limit', () => {
    const { limits } = make();
    for (let k = 0; k < 12; k++) limits.allowInbox('thread:t1');
    for (let k = 0; k < 20; k++) expect(limits.allowInbox('thread:t1')).toBe(false);
    for (let k = 0; k < 48; k++) expect(limits.allowNotice()).toBe(true);
    expect(limits.allowNotice()).toBe(false);
  });

  it('writes one log line for each hour in which a limit dropped something, with the count and no text', () => {
    const { limits, lines, tick } = make(10 * HOUR);
    for (let k = 0; k < 15; k++) limits.allowInbox('thread:secret-name');
    expect(lines).toEqual([]);   // the count of the hour is written when the hour is over
    tick(HOUR);                   // the next hour: a call writes the line of the hour before
    expect(limits.allowInbox('thread:other')).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[push\] notification limits dropped 3 notifications in the hour from 1970-01-01T10:00:00\.000Z$/);
    expect(lines[0]).not.toContain('secret-name');
    tick(HOUR);
    limits.allowNotice();
    expect(lines).toHaveLength(1);   // an hour with no drop writes nothing
  });
});
