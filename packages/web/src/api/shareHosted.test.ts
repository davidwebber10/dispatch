// The free relay's refusals as plain words (hosted relay, Part A), and the thread's relay notice.
import { describe, expect, it } from 'vitest';
import { shareErrorText, threadSharesFrom } from './share';

const OWN = 'Use your own: Settings → Sharing → Use my own server.';

describe('the free relay in plain words', () => {
  it('relay_budget, install_quota, banned and the registration refusals', () => {
    expect(shareErrorText(Object.assign(new Error('x'), { code: 'relay_budget' }))).toBe(`The free relay is full today. ${OWN}`);
    expect(shareErrorText(new Error('Request failed: 429 — install_quota'))).toBe(`This Mac has used its part of the free relay for today. ${OWN}`);
    expect(shareErrorText(Object.assign(new Error('x'), { code: 'banned' }))).toContain(OWN);
    expect(shareErrorText(Object.assign(new Error('x'), { code: 'relay_closed' }))).toBe(`The free relay is not open yet. ${OWN}`);
    expect(shareErrorText(Object.assign(new Error('x'), { code: 'relay_signup_full' }))).toContain('no new installs today');
  });

  it('threadSharesFrom keeps the relay notice', () => {
    const notice = { mode: 'view', code: 'budget', message: `The free relay is full today. ${OWN}`, at: 1 };
    expect(threadSharesFrom({ view: null, interact: null, notice })).toEqual({ view: null, interact: null, notice });
    expect(threadSharesFrom({ view: null, interact: null })).toEqual({ view: null, interact: null });
  });
});
