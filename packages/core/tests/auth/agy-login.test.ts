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
