import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { AGY_LOGIN_MSG, AgyLogin, type AgyLoginDeps } from '../../src/auth/agy-login.js';

// The real lines of `agy acp --login` (agy 1.5.18), with a fake that accepts one code.
const FAKE = `
console.log('Open this link in a browser to log in with Google:\\n\\n  https://accounts.google.com/o/oauth2/auth?client_id=x&state=y\\n');
console.log('Then paste the authorization code, or the full URL of the page you land on, and press Enter:\\n');
let got = '';
process.stdin.on('data', (d) => { got += d; });
process.stdin.on('end', () => {
  if (got.trim() === 'good-code') process.exit(0);
  console.log('login failed: invalid_grant for ' + got.trim() + ' see https://x.example/?secret=1');
  process.exit(1);
});
`;

const logins: AgyLogin[] = [];
afterEach(() => { for (const l of logins.splice(0)) l.cancel(); });

function make(over: Partial<AgyLoginDeps> = {}, script = FAKE) {
  const args: string[][] = [];
  const l = new AgyLogin({
    resolveBin: async () => '/x/agy',
    spawn: (_cmd, a) => { args.push(a); return spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] }); },
    signedIn: async () => true,
    ...over,
  });
  logins.push(l);
  return { l, args };
}

describe('AgyLogin', () => {
  it('gives the Google link, then completes with a good code', async () => {
    const { l, args } = make();
    const s = await l.start();
    expect(args).toEqual([['acp', '--login']]);
    expect(s).toMatchObject({ status: 'awaiting_code', url: 'https://accounts.google.com/o/oauth2/auth?client_id=x&state=y' });
    expect((await l.start()).id).toBe(s.id); // a reload keeps the attempt
    expect(args).toHaveLength(1);
    expect(await l.submit('  good-code\n', s.id)).toMatchObject({ status: 'complete', url: null, error: null });
    expect(l.status()?.status).toBe('complete');
  });

  it('reports a refused code with no code and no link in the message', async () => {
    // A refused code leaves agy signed out (agy 1.5.19: "token exchange failed: oauth2: invalid_grant", exit 1).
    const { l } = make({ signedIn: async () => false });
    await l.start();
    const s = await l.submit('bad-code');
    expect(s.status).toBe('error');
    expect(s.error).toContain('login failed');
    expect(s.error).not.toContain('bad-code');
    expect(s.error).not.toContain('secret=1');
  });

  // The success exit of `agy acp --login` was never seen with a real account. If the exchange worked
  // and the process still ends non-zero (its ACP side sees the closed input, say), agy's own sign-in
  // check is the answer: the person is signed in, and the card must not say the sign-in failed.
  it('completes when the code worked but the process exits non-zero, by the sign-in check', async () => {
    const script = FAKE.replace("if (got.trim() === 'good-code') process.exit(0);", "if (got.trim() === 'good-code') { console.log('acp: stdin closed'); process.exit(1); }");
    const { l } = make({}, script);
    await l.start();
    expect(await l.submit('good-code')).toMatchObject({ status: 'complete', error: null });
  });

  it('does not say complete when the CLI still reads signed out', async () => {
    const { l } = make({ signedIn: async () => false });
    await l.start();
    expect(await l.submit('good-code')).toMatchObject({ status: 'error', error: AGY_LOGIN_MSG.notSignedIn });
  });

  it('refuses an empty code, an old attempt, and a code with no attempt', async () => {
    const { l } = make();
    await expect(l.submit('x')).rejects.toThrow(AGY_LOGIN_MSG.notWaiting);
    await l.start();
    await expect(l.submit('   ')).rejects.toThrow(AGY_LOGIN_MSG.emptyCode);
    await expect(l.submit('good-code', 'other-id')).rejects.toThrow(AGY_LOGIN_MSG.notWaiting);
  });

  it('says when agy is missing, or gives no link', async () => {
    expect(await make({ resolveBin: async () => null }).l.start()).toMatchObject({ status: 'error', error: AGY_LOGIN_MSG.notInstalled });
    expect(await make({}, "console.log('boom'); process.exit(1)").l.start()).toMatchObject({ status: 'error', error: expect.stringContaining('boom') });
    expect(await make({ startTimeoutMs: 100 }, 'setInterval(() => {}, 1000)').l.start()).toMatchObject({ status: 'error', error: AGY_LOGIN_MSG.noUrl });
  });
});

// Plan 2026-12-08 Task 13: a sign-in for an added Antigravity account runs `agy acp --login` with
// the environment of that account (its HOME). One sign-in at a time; each answers for its own target.
describe('AgyLogin with an account', () => {
  /** A fake whose stdin is watched: `written` holds every text sent to each child, by start order. */
  function makeWatched(over: Partial<AgyLoginDeps> = {}) {
    const calls: { args: string[]; env?: Record<string, string> }[] = [];
    const written: string[][] = [];
    const checks: (Record<string, string> | undefined)[] = [];
    const l = new AgyLogin({
      resolveBin: async () => '/x/agy',
      spawn: (_cmd, a, env) => {
        calls.push({ args: a, env });
        const child = spawn(process.execPath, ['-e', FAKE], { stdio: ['pipe', 'pipe', 'pipe'] });
        const mine: string[] = [];
        written.push(mine);
        const write = child.stdin.write.bind(child.stdin);
        const end = child.stdin.end.bind(child.stdin);
        (child.stdin as any).write = (chunk: unknown, ...rest: unknown[]) => { mine.push(String(chunk)); return (write as any)(chunk, ...rest); };
        (child.stdin as any).end = (chunk?: unknown, ...rest: unknown[]) => { if (typeof chunk === 'string' || Buffer.isBuffer(chunk)) mine.push(String(chunk)); return (end as any)(chunk, ...rest); };
        return child;
      },
      signedIn: async (env) => { checks.push(env); return true; },
      ...over,
    });
    logins.push(l);
    return { l, calls, written, checks };
  }

  it('a sign-in for an account runs agy with the environment of that account', async () => {
    const { l, calls, checks } = makeWatched();
    const s = await l.start({ accountId: 'g2', env: { HOME: '/acct/g2' } });
    expect(calls).toEqual([{ args: ['acp', '--login'], env: { HOME: '/acct/g2' } }]);
    expect(s).toMatchObject({ status: 'awaiting_code', accountId: 'g2' });
    expect(await l.submit('good-code', s.id)).toMatchObject({ status: 'complete', accountId: 'g2' });
    expect(checks).toEqual([{ HOME: '/acct/g2' }]);
  });

  it('the CLI login runs with no account environment, as before', async () => {
    const { l, calls, checks } = makeWatched();
    const s = await l.start();
    expect(calls).toEqual([{ args: ['acp', '--login'], env: undefined }]);
    expect(s.accountId).toBeUndefined();
    await l.submit('good-code', s.id);
    expect(checks).toEqual([undefined]);
  });

  it('status answers for its own target only', async () => {
    const { l } = makeWatched();
    const s = await l.start({ accountId: 'g2', env: { HOME: '/acct/g2' } });
    expect(l.status('g2')?.id).toBe(s.id);
    expect(l.status()).toBeNull();
    expect(l.status('g3')).toBeNull();
    await l.submit('good-code', s.id);
    expect(l.status('g2')?.status).toBe('complete'); // the finished attempt, still its own
    expect(l.status()).toBeNull();
  });

  // Review Focus 5.
  it('a sign-in for another account ends the first, and its code never reaches the second process', async () => {
    const { l, calls, written } = makeWatched();
    const a = await l.start({ accountId: 'g2', env: { HOME: '/acct/g2' } });
    const b = await l.start({ accountId: 'g3', env: { HOME: '/acct/g3' } });
    expect(b.id).not.toBe(a.id);
    expect(calls.map((c) => c.env)).toEqual([{ HOME: '/acct/g2' }, { HOME: '/acct/g3' }]);
    await expect(l.submit('CODE-A', a.id)).rejects.toThrow(AGY_LOGIN_MSG.notWaiting);
    expect(written[1]).toEqual([]);
    expect(written[0]).toEqual([]);
    expect(l.status('g2')).toBeNull();
    expect(l.status('g3')?.id).toBe(b.id);
    // A code for the second goes to the second.
    expect(await l.submit('good-code', b.id)).toMatchObject({ status: 'complete', accountId: 'g3' });
    expect(written[1]).toEqual(['good-code\n']);
  });

  it('a code with no attempt id never goes to the attempt of another account', async () => {
    const { l, written } = makeWatched();
    await l.start({ accountId: 'g2', env: { HOME: '/acct/g2' } });
    // No id: the code is for the CLI login (the Setup screen), which has no attempt now.
    await expect(l.submit('CODE')).rejects.toThrow(AGY_LOGIN_MSG.notWaiting);
    expect(written[0]).toEqual([]);
  });

  it('a start for the same target gives back the attempt that waits', async () => {
    const { l, calls } = makeWatched();
    const a = await l.start({ accountId: 'g2', env: { HOME: '/acct/g2' } });
    const again = await l.start({ accountId: 'g2', env: { HOME: '/acct/g2' } });
    expect(again.id).toBe(a.id);
    expect(calls).toHaveLength(1);
  });

  it('two starts at the same time for two accounts: the later one wins, the earlier one ends', async () => {
    const { l, calls } = makeWatched();
    const [a, b] = await Promise.all([
      l.start({ accountId: 'g2', env: { HOME: '/acct/g2' } }),
      l.start({ accountId: 'g3', env: { HOME: '/acct/g3' } }),
    ]);
    expect(b).toMatchObject({ status: 'awaiting_code', accountId: 'g3' });
    expect(a.accountId).toBe('g2');
    expect(a.status).not.toBe('awaiting_code');
    expect(l.status('g3')?.id).toBe(b.id);
    expect(l.status('g2')).toBeNull();
    expect(calls.map((c) => c.env?.HOME).filter(Boolean)).toContain('/acct/g3');
  });

  it('cancel with an account ends only that account’s attempt', async () => {
    const { l } = makeWatched();
    const s = await l.start({ accountId: 'g2', env: { HOME: '/acct/g2' } });
    l.cancel(); // the CLI login's cancel (Settings → Setup): not this attempt
    expect(l.status('g2')?.id).toBe(s.id);
    l.cancel('g3');
    expect(l.status('g2')?.id).toBe(s.id);
    l.cancel('g2');
    expect(l.status('g2')).toBeNull();
  });
});
