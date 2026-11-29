// packages/core/src/auth/agy-login.ts
//
// Sign Antigravity in from the app, with no terminal: `agy acp --login` over plain pipes. Dispatch
// never reads, parses or stores a token: the CLI writes its own credential.
//
// Measured on agy 1.5.18 (2026-11-27), with plain pipes and no TTY, signed out:
//   stdout: "Open this link in a browser to log in with Google:"
//   stdout: https://accounts.google.com/o/oauth2/auth?…&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&…
//   stdout: "Then paste the authorization code, or the full URL of the page you land on, and press Enter:"
//   closed stdin: "login cancelled: no authorization code was entered", exit 1
// agy 1.5.19 (2026-11-28): a wrong code reaches Google and ends with "couldn't log in: token exchange
// failed: oauth2: "invalid_grant"", exit 1. The success path was NOT seen: it needs a person to sign in.
// Success is "the sign-in check says signed in", or "the process exited 0 and the check does not say
// signed out".

import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { childEnv } from '../platform/inherited-env.js';
import { killWithGrace } from '../platform/kill-grace.js';
import { detectProvider, resolveBin } from '../setup/detect.js';
import type { LoginSession } from './claude-login.js';

const URL_RE = /https:\/\/accounts\.google\.com\/o\/oauth2\/[^\s"'<>]+/;

export const AGY_LOGIN_MSG = {
  notInstalled: 'Antigravity is not installed on this computer.',
  noUrl: 'Antigravity did not give a sign-in link. Try again in a minute.',
  timeout: 'The sign-in took too long and was stopped. Start it again.',
  emptyCode: 'Paste the code, or the full address of the page you landed on.',
  badCode: 'That does not look like a code. Copy it again.',
  notWaiting: 'This sign-in ended. Start it again.',
  notSignedIn: 'Antigravity says you are still not signed in. Start the sign-in again.',
} as const;

export interface AgyLoginDeps {
  resolveBin: () => Promise<string | null>;
  spawn: (command: string, args: string[]) => ChildProcessWithoutNullStreams;
  signedIn: () => Promise<boolean | 'unknown'>;
  startTimeoutMs: number;
  exchangeTimeoutMs: number;
  sessionTimeoutMs: number;
}

const defaults = (): AgyLoginDeps => ({
  resolveBin: () => resolveBin('agy'),
  // BROWSER is a no-op: the person opens the link on the device in their hand.
  spawn: (command, args) => nodeSpawn(command, args, { env: childEnv({ BROWSER: 'true' }), stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams,
  signedIn: async () => (await detectProvider('agy', { fresh: true })).signedIn,
  startTimeoutMs: 45_000,
  exchangeTimeoutMs: 90_000,
  sessionTimeoutMs: 10 * 60_000,
});

interface Live {
  session: LoginSession;
  child: ChildProcessWithoutNullStreams;
  out: string;
  exited: Promise<number>;
  timer: NodeJS.Timeout;
}

/** One sign-in at a time. */
export class AgyLogin {
  private live: Live | null = null;
  private finished: LoginSession | null = null;
  private starting: Promise<LoginSession> | null = null;
  private readonly deps: AgyLoginDeps;

  constructor(deps: Partial<AgyLoginDeps> = {}) { this.deps = { ...defaults(), ...deps }; }

  status(): LoginSession | null {
    const s = this.live?.session ?? this.finished;
    return s ? { ...s } : null;
  }

  /** Start, or give back the attempt that waits for its code (a reload must not end it). */
  start(): Promise<LoginSession> {
    if (this.live?.session.status === 'awaiting_code') return Promise.resolve({ ...this.live.session });
    this.starting ??= this.startNow().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async startNow(): Promise<LoginSession> {
    this.cancel();
    const session: LoginSession = { id: randomUUID(), status: 'starting', url: null, error: null, createdAt: new Date().toISOString() };
    const bin = await this.deps.resolveBin();
    if (!bin) return this.end(session, AGY_LOGIN_MSG.notInstalled);
    const child = this.deps.spawn(bin, ['acp', '--login']);
    let done: (code: number) => void = () => {};
    const live: Live = {
      session, child, out: '',
      exited: new Promise<number>((resolve) => { done = resolve; }),
      timer: setTimeout(() => this.fail(live, AGY_LOGIN_MSG.timeout), this.deps.sessionTimeoutMs),
    };
    live.timer.unref?.();
    this.live = live;
    const collect = (d: Buffer) => { live.out = (live.out + d.toString()).slice(-8000); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.stdin.on('error', () => {});
    child.on('error', (err) => { done(1); this.fail(live, `Could not start Antigravity: ${err.message}`); });
    child.on('close', (code) => done(code ?? 1));

    return new Promise<LoginSession>((resolve) => {
      const give = () => { clearTimeout(timer); child.stdout.off('data', look); resolve(this.status()!); };
      const look = () => {
        // The link is whole once the line after it started.
        const url = new RegExp(`(${URL_RE.source})\\s`).exec(live.out)?.[1];
        if (!url) return;
        live.session.status = 'awaiting_code';
        live.session.url = url;
        give();
      };
      const timer = setTimeout(() => { this.fail(live, AGY_LOGIN_MSG.noUrl); give(); }, this.deps.startTimeoutMs);
      timer.unref?.();
      child.stdout.on('data', look);
      void live.exited.then(() => {
        if (live.session.status === 'starting') this.fail(live, this.reason(live, ''));
        else if (live.session.status === 'awaiting_code') this.fail(live, AGY_LOGIN_MSG.notWaiting);
        give();
      });
    });
  }

  async submit(raw: string, id?: string): Promise<LoginSession> {
    const live = this.live;
    if (!live || live.session.status !== 'awaiting_code' || (id && id !== live.session.id)) throw new Error(AGY_LOGIN_MSG.notWaiting);
    const code = String(raw ?? '').replace(/\s+/g, '');
    if (!code) throw new Error(AGY_LOGIN_MSG.emptyCode);
    if (code.length > 4096 || /[^\x21-\x7e]/.test(code)) throw new Error(AGY_LOGIN_MSG.badCode);
    live.session.status = 'exchanging';
    const from = live.out.length;
    live.child.stdin.end(`${code}\n`);
    let timer: NodeJS.Timeout | undefined;
    const exit = await Promise.race([live.exited, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), this.deps.exchangeTimeoutMs); timer.unref?.(); })]);
    clearTimeout(timer);
    if (this.live !== live) return this.status() ?? { ...live.session };
    if (exit === null) return this.fail(live, AGY_LOGIN_MSG.timeout);
    const signedIn = await this.deps.signedIn().catch(() => 'unknown' as const);
    // A non-zero exit is a failure unless agy's own check says signed in: the success exit was not
    // seen with a real account (a refused code, measured on 1.5.19, exits 1 and stays signed out).
    if (exit !== 0 && signedIn !== true) return this.fail(live, this.reason(live, code, from));
    if (signedIn === false) return this.fail(live, AGY_LOGIN_MSG.notSignedIn);
    live.session.status = 'complete';
    live.session.url = null;
    return this.end(live.session, null);
  }

  cancel(): void {
    const live = this.live;
    this.live = null;
    this.finished = null;
    if (!live) return;
    clearTimeout(live.timer);
    killWithGrace(live.child);
  }

  /** The CLI's own last line, with no link and no code in it. */
  private reason(live: Live, code: string, from = 0): string {
    let line = live.out.slice(from).split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '';
    line = line.replace(/https?:\/\/\S+/g, '(link)');
    if (code) line = line.split(code).join('(code)');
    return line ? `The sign-in did not finish. Antigravity said: ${line.slice(-300)}` : AGY_LOGIN_MSG.notWaiting;
  }

  private fail(live: Live, message: string): LoginSession {
    if (this.live !== live) return this.status() ?? { ...live.session };
    killWithGrace(live.child);
    live.session.status = 'error';
    live.session.url = null;
    return this.end(live.session, message);
  }

  private end(session: LoginSession, error: string | null): LoginSession {
    if (this.live?.session === session) {
      clearTimeout(this.live.timer);
      this.live = null;
    }
    if (error) { session.status = 'error'; session.error = error; }
    this.finished = session;
    return { ...session };
  }
}
