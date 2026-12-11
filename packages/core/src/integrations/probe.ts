/**
 * The check Dispatch makes by itself, with no thread involved (docs/integrations.md "Check"):
 *
 *   probeRemote   one bare MCP `initialize` POST to a remote row's URL, with the row's own headers
 *                 (their ${NAME} values resolved) and never a token. A 401 says the server needs a
 *                 sign-in; the challenge (WWW-Authenticate resource_metadata) or the server's
 *                 protected-resource metadata says it is an OAuth sign-in. Nothing is stored.
 *   checkStdio    a local command row: start it once, `initialize`, `tools/list`, stop it.
 *
 * Neither reads or writes mcp-remote's token files: a signed-in row is checked through its shared
 * copy (shared-proxy.ts check), which holds the token.
 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import * as readline from 'node:readline';
import { discoverProtectedResource } from './oauth-sign-in.js';

export type RemoteProbe =
  /** The server wants a sign-in. `oauth`: it publishes OAuth details (or names them in its challenge). */
  | { kind: 'auth_required'; oauth: boolean; metadataUrl?: string }
  /** The server answered the request without a sign-in (or with an answer that is not about one). */
  | { kind: 'reachable'; status: number }
  /** No answer: the reason in plain words (a DNS name not found, a refused connection, a timeout). */
  | { kind: 'unreachable'; reason: string };

const PROTOCOL = '2025-06-18';

/** The reason a fetch failed, from its cause code when there is one. */
function failReason(e: unknown, timedOut: boolean): string {
  if (timedOut) return 'no answer in time';
  const cause = (e as { cause?: { code?: unknown } })?.cause;
  const code = typeof cause?.code === 'string' ? cause.code : (e as NodeJS.ErrnoException)?.code;
  const words: Record<string, string> = {
    ENOTFOUND: 'the name was not found (ENOTFOUND)', ECONNREFUSED: 'the connection was refused (ECONNREFUSED)',
    ECONNRESET: 'the connection was reset (ECONNRESET)', ETIMEDOUT: 'no answer in time (ETIMEDOUT)',
    CERT_HAS_EXPIRED: 'its certificate has expired', DEPTH_ZERO_SELF_SIGNED_CERT: 'its certificate is self-signed',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'its certificate could not be checked',
  };
  if (typeof code === 'string') return words[code] ?? `the request failed (${code})`;
  if ((cause as { message?: unknown })?.message === 'bad port') return 'the port is one that web requests may not use';
  return 'the request failed';
}

/** `resource_metadata="…"` of a Bearer challenge, or undefined. */
export function challengeMetadata(header: string | null): string | undefined {
  if (!header) return undefined;
  const m = /resource_metadata\s*=\s*"([^"]+)"/i.exec(header) ?? /resource_metadata\s*=\s*([^\s,]+)/i.exec(header);
  if (!m) return undefined;
  try { const u = new URL(m[1]); return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : undefined; } catch { return undefined; }
}

/**
 * One bare `initialize` to the server. `headers`: the row's headers with their values resolved;
 * they go only to the server's own URL. A redirect is not followed (a login page is not an answer).
 */
export async function probeRemote(url: string, headers: Record<string, string>, f: typeof fetch = fetch, timeoutMs = 10_000): Promise<RemoteProbe> {
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
  timer.unref?.();
  let res: Response;
  try {
    res = await f(url, {
      method: 'POST',
      redirect: 'manual',
      signal: ctl.signal,
      headers: {
        ...headers,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'dispatch-check', version: '1' } } }),
    });
  } catch (e) {
    clearTimeout(timer);
    return { kind: 'unreachable', reason: failReason(e, timedOut) };
  }
  clearTimeout(timer);
  try { await res.body?.cancel(); } catch { /* gone */ }
  if (res.status === 401 || (res.status === 403 && /bearer/i.test(res.headers.get('www-authenticate') ?? ''))) {
    const metadataUrl = challengeMetadata(res.headers.get('www-authenticate'));
    if (metadataUrl) return { kind: 'auth_required', oauth: true, metadataUrl };
    let meta = null;
    try { meta = await discoverProtectedResource(url, f, undefined, Math.min(timeoutMs, 8_000)); } catch { meta = null; }
    return { kind: 'auth_required', oauth: !!meta };
  }
  return { kind: 'reachable', status: res.status };
}

export type StdioCheck = { ok: true; tools: number } | { ok: false; message: string };

/**
 * Start a local command row once and ask for its tools. `env` is the whole environment of the
 * process (the caller builds it: the daemon env without its credentials, plus the row's values).
 * The process runs in its own group and the whole group is stopped after the answer.
 */
export function checkStdio(
  launch: { command: string; args: string[]; env: Record<string, string> },
  opts: { timeoutMs?: number; spawn?: typeof nodeSpawn; cwd?: string } = {},
): Promise<StdioCheck> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  return new Promise<StdioCheck>((resolve) => {
    let child: ChildProcess;
    let done = false;
    const finish = (r: StdioCheck) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child?.stdin?.end(); } catch { /* gone */ }
      try { if (child?.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM'); else child?.kill('SIGTERM'); } catch { /* gone */ }
      const pid = child?.pid;
      if (pid) setTimeout(() => { try { process.kill(process.platform !== 'win32' ? -pid : pid, 'SIGKILL'); } catch { /* gone */ } }, 3_000).unref?.();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, message: `The command did not answer in ${Math.round(timeoutMs / 1000)} s.` }), timeoutMs);
    timer.unref?.();
    try {
      child = (opts.spawn ?? nodeSpawn)(launch.command, launch.args, { stdio: ['pipe', 'pipe', 'pipe'], env: launch.env, detached: process.platform !== 'win32', ...(opts.cwd ? { cwd: opts.cwd } : {}) });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      return finish({ ok: false, message: code === 'ENOENT' ? 'The command was not found (ENOENT).' : `The command could not start (${code ?? 'failed'}).` });
    }
    child.once('error', (e) => {
      const code = (e as NodeJS.ErrnoException)?.code;
      finish({ ok: false, message: code === 'ENOENT' ? 'The command was not found (ENOENT).' : `The command could not start (${code ?? 'failed'}).` });
    });
    child.once('exit', (code, signal) => finish({ ok: false, message: `The command stopped before it answered (${signal ? `signal ${signal}` : `exit code ${code}`}).` }));
    child.stdin?.on('error', () => { /* exit handles it */ });
    // Read and dropped: the card never shows a server's own words (they may echo a value of the row's env).
    child.stderr?.resume();
    const send = (m: unknown) => { try { child.stdin?.write(JSON.stringify(m) + '\n'); } catch { /* exit handles it */ } };
    if (child.stdout) {
      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        let m: any;
        try { m = JSON.parse(line); } catch { return; }
        if (m?.id === 1) {
          if (!m.result) return finish({ ok: false, message: 'The server refused the start request.' });
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        } else if (m?.id === 2) {
          if (!m.result || !Array.isArray(m.result.tools)) return finish({ ok: false, message: 'The server did not list its tools.' });
          finish({ ok: true, tools: m.result.tools.length });
        }
      });
    }
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'dispatch-check', version: '1' } } });
  });
}
