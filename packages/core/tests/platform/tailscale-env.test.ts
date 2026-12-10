import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TAILSCALE_MAC_APP_BIN, TAILSCALE_STATUS_MAX_BUFFER, tailscaleCliEnv } from '../../src/platform/tailscale-env.js';
import { tailscaleStatusWith } from '../../src/platform/darwin.js';

describe('tailscaleCliEnv', () => {
  test('adds TAILSCALE_BE_CLI=1 to the daemon env, so the macOS app binary is a CLI under launchd', () => {
    const env = tailscaleCliEnv({ HOME: '/Users/x', PATH: '/usr/bin' });
    expect(env.TAILSCALE_BE_CLI).toBe('1');
    expect(env.HOME).toBe('/Users/x');
    expect(env.PATH).toBe('/usr/bin');
  });
  test("drops the daemon's own secrets and PORT", () => {
    const env = tailscaleCliEnv({ PORT: '3456', DISPATCH_AUTH: 'k', DISPATCH_BOX_TOKEN: 'b', CLAUDE_CODE_OAUTH_TOKEN: 'c', USER: 'u' });
    expect(env).toEqual({ USER: 'u', TAILSCALE_BE_CLI: '1' });
  });
  test('defaults to process.env', () => {
    expect(tailscaleCliEnv().TAILSCALE_BE_CLI).toBe('1');
  });
});

describe('darwin tailscaleStatus', () => {
  test('runs the app binary with the CLI env, no peer list and a buffer bound', async () => {
    const calls: Array<{ bin: string; args: string[]; opts: { timeout: number; maxBuffer: number; env: Record<string, string> } }> = [];
    const r = await tailscaleStatusWith((bin, args, opts, cb) => {
      calls.push({ bin, args, opts });
      cb(null, JSON.stringify({ Self: { TailscaleIPs: ['100.64.0.9'], HostName: 'Mac', Online: true } }));
    });
    expect(r).toEqual({ ip: '100.64.0.9', hostname: 'Mac', online: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].bin).toBe(TAILSCALE_MAC_APP_BIN);
    expect(calls[0].args).toEqual(['status', '--json', '--peers=false']);
    expect(calls[0].opts.env.TAILSCALE_BE_CLI).toBe('1');
    expect(calls[0].opts.maxBuffer).toBe(TAILSCALE_STATUS_MAX_BUFFER);
    expect(calls[0].opts.maxBuffer).toBeGreaterThan(1024 * 1024);
  });
  test('the null shape when the binary fails (the GUI error) or prints no JSON', async () => {
    const none = { ip: null, hostname: null, online: false };
    expect(await tailscaleStatusWith((_b, _a, _o, cb) => cb(new Error('The Tailscale GUI failed to start'), ''))).toEqual(none);
    expect(await tailscaleStatusWith((_b, _a, _o, cb) => cb(null, 'not json'))).toEqual(none);
  });
});

/**
 * Every run of a Tailscale binary must take the CLI env (security review 1, finding 6: the first scan had three holes).
 *
 * A "Tailscale file" names a Tailscale binary: the app path, the shared constant, `tailscale.exe`, or any string
 * literal that starts with the word `tailscale` (`'tailscale'`, `"tailscale status --json"`, a template). In such a
 * file EACH exec-like call (execFile, execFileSync, exec, execSync, spawn, spawnSync, fork, also as a member such as
 * `deps.execFile`) must pass `tailscaleCliEnv(` in its own argument list, or start with a literal program that is not
 * Tailscale (`'which'`), or be one of the reviewed calls below. A second run in a file is not excused by the first.
 * An absolute path literal that STARTS with `/api/` is a daemon route, not a binary, and does not mark a file.
 */
export const TS_FILE_MARK = /Tailscale\.app\/Contents\/MacOS|tailscale\.exe|TAILSCALE_MAC_APP_BIN|(['"`])tailscale(?=\1|\s|\.exe)|(['"`])(?!\/api\/)(?:\/|[A-Za-z]:\\)[^'"`\n]*[/\\]tailscale(?:\.exe)?(?=\2|\s)/;
const EXEC_NAMES = 'execFileSync|execFile|execSync|exec|spawnSync|spawn|fork';

/**
 * Other names for an exec-like function in this file (security review 2, notes): `const run = execFile`,
 * `const run = promisify(execFile)`, `const { execFile: run } = cp`, `import { execFile as run }`.
 */
function aliasesOf(src: string): string[] {
  const out = new Set<string>();
  const assign = new RegExp(`(?:const|let|var)\\s+([\\w$]+)\\s*=\\s*(?:(?:util\\.)?promisify\\s*\\(\\s*)?(?:[\\w$.]*\\.)?(?:${EXEC_NAMES})\\b(?!\\s*\\()`, 'g');
  for (const m of src.matchAll(assign)) out.add(m[1]);
  const renamed = new RegExp(`\\b(?:${EXEC_NAMES})\\s*(?::|\\bas\\b)\\s*([\\w$]+)`, 'g');
  // `execFile: async (...) => ...` is an object property, not a rename.
  for (const m of src.matchAll(renamed)) if (!/^(?:async|function|await|new|true|false|null|undefined)$/.test(m[1])) out.add(m[1]);
  return [...out];
}

function callPattern(src: string): RegExp {
  const names = [EXEC_NAMES, ...aliasesOf(src)].join('|');
  return new RegExp(`(?:(?<![\\w$.])|(?<=\\.))(${names})\\s*\\(`, 'g');
}

/** A literal program that is a Tailscale binary: `tailscale`, `tailscale.exe`, any path that ends in one, the app path. */
const TS_PROGRAM = /^tailscale\b|[/\\]tailscale(?:\.exe)?$|Tailscale\.app/i;

/** The text of a call from its opening paren to the matching closing one (strings and templates skipped). */
export function callText(src: string, open: number): string {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '`') {
      const q = c;
      for (i++; i < src.length && src[i] !== q; i++) if (src[i] === '\\') i++;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return src.slice(open, i + 1);
  }
  return src.slice(open);
}

/** The exec-like calls of a Tailscale file that do not carry the env. `rel` keys the reviewed list. */
export function unguardedCalls(src: string, rel: string, reviewed: Record<string, string>): string[] {
  if (!TS_FILE_MARK.test(src)) return [];
  const out: string[] = [];
  for (const m of src.matchAll(callPattern(src))) {
    // A regex's `.exec(` is not a process: only the bare `exec(` is.
    if (m[1] === 'exec' && src[m.index! - 1] === '.') continue;
    const text = callText(src, m.index! + m[0].length - 1);
    if (text.includes('tailscaleCliEnv(')) continue;
    const first = /^\(\s*(['"`])([^'"`]*)\1/.exec(text);
    if (first && !TS_PROGRAM.test(first[2])) continue;
    const key = `${rel} ${m[1]}${text.replace(/\s+/g, ' ').slice(0, 60)}`;
    if (key in reviewed) continue;
    out.push(key);
  }
  return out;
}

/**
 * Calls that run a Tailscale binary with the env given by the caller, each checked by a unit test, and calls that
 * never run Tailscale. A new call in a Tailscale file is not here and fails the scan until someone reviews it.
 */
const REVIEWED: Record<string, string> = {
  'src/platform/darwin.ts execFile(bin, args, { ...opts, encoding: \'utf-8\' }, (err, stdout) =>': 'tailscaleStatusWith gives opts.env = tailscaleCliEnv() (tailscale-env.test.ts "darwin tailscaleStatus")',
  'src/auth/tailscale-access.ts execFile(bin, args, { ...opts, encoding: \'utf-8\' }, (err, stdout) =>': 'execWith gives opts.env = tailscaleCliEnv() (tailscale-access.test.ts "the CLI runner")',
  'src/auth/tailscale-access.ts exec(bin, args)': 'the injected TsExec: the default is execWith (above)',
  'src/platform/wsl.ts execFile(cmd: string, args: string[], opts?: { env?: Record<string, ': 'a type signature, not a call',
  'src/setup/detect.ts exec(bin, probe.args, { timeout: 5000, env })': 'an agent CLI probe (bin from the provider table), not Tailscale',
  'src/setup/detect.ts exec(bin, [\'--version\'], { timeout: 4000 })': 'an agent CLI version probe, not Tailscale',
  'src/setup/detect.ts exec(bin, probe.args, { timeout: 5000, env: childEnv(env) })': 'an agent CLI probe, not Tailscale',
};

describe('source scan: every Tailscale binary run uses tailscaleCliEnv', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const core = path.resolve(here, '../..');
  const roots = [path.join(core, 'src'), path.resolve(core, '../cli/src')];
  const files: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== 'dist') walk(p); continue; }
      if (/\.(ts|mts|js|mjs|cjs)$/.test(e.name) && !/\.test\.(ts|js)$/.test(e.name)) files.push(p);
    }
  };
  roots.forEach(walk);
  const rel = (f: string) => path.relative(core, f).split(path.sep).join('/');

  test('the scan sees the known call sites', () => {
    const r = files.map(rel);
    for (const f of ['src/platform/darwin.ts', 'src/auth/tailscale-access.ts', 'src/setup/detect.ts', 'src/platform/wsl.ts']) expect(r).toContain(f);
  });

  test('each exec-like call in a Tailscale file carries the env, or is reviewed', () => {
    const offenders = files
      .filter((f) => !f.endsWith(path.join('platform', 'tailscale-env.ts')))
      .flatMap((f) => unguardedCalls(fs.readFileSync(f, 'utf-8'), rel(f), REVIEWED));
    expect(offenders).toEqual([]);
  });

  test('every reviewed call still exists (a stale entry would excuse a new call with the same text)', () => {
    const all = files.flatMap((f) => unguardedCalls(fs.readFileSync(f, 'utf-8'), rel(f), {}));
    for (const k of Object.keys(REVIEWED)) expect(all, k).toContain(k);
  });

  test('no file keeps its own copy of the app path', () => {
    const copies = files.filter((f) => !f.endsWith(path.join('platform', 'tailscale-env.ts')) && /Tailscale\.app\/Contents\/MacOS/.test(fs.readFileSync(f, 'utf-8')));
    expect(copies).toEqual([]);
  });
});

describe('the scan catches the three holes of the first one', () => {
  const run = (src: string) => unguardedCalls(src, 'x.ts', {});
  test('a command line in one string', () => {
    expect(run(`import { execSync } from 'node:child_process';\nexecSync('tailscale status --json');`)).toHaveLength(1);
  });
  test('the binary in a variable, in a file that names no app path', () => {
    expect(run(`const bin = 'tailscale';\nexecFile(bin, ['status'], () => {});`)).toHaveLength(1);
  });
  test('one guarded call does not excuse a second one', () => {
    const src = `const bin = 'tailscale';\nexecFile(bin, ['a'], { env: tailscaleCliEnv() }, cb);\nspawn(bin, ['b']);`;
    expect(run(src)).toEqual(['x.ts spawn(bin, [\'b\'])']);
  });
  test('review 2: an alias of an exec-like function counts (assignment, promisify, rename, import as)', () => {
    expect(run(`const bin = 'tailscale';\nconst run = execFile;\nrun(bin, ['status']);`)).toEqual(['x.ts run(bin, [\'status\'])']);
    expect(run(`const bin = 'tailscale';\nconst run = promisify(execFile);\nawait run(bin, ['status']);`)).toHaveLength(1);
    expect(run(`const bin = 'tailscale';\nconst { execFile: go } = cp;\ngo(bin, []);`)).toHaveLength(1);
    expect(run(`import { execFile as go } from 'node:child_process';\nconst bin = 'tailscale';\ngo(bin, []);`)).toHaveLength(1);
  });
  test('review 2: an absolute path to the binary marks the file and is not excused as a literal program', () => {
    expect(run(`execFile('/usr/bin/tailscale', ['status']);`)).toHaveLength(1);
    expect(run(`execFile('C:\\\\Program Files\\\\Tailscale\\\\tailscale.exe', ['status']);`)).toHaveLength(1);
    expect(run(`execFile('/usr/bin/tailscale', ['status'], { env: tailscaleCliEnv() });`)).toEqual([]);
    // An API path that ends in /tailscale is not a binary (the CLI asks the daemon for the switch).
    expect(TS_FILE_MARK.test("fetch(`http://localhost:${port}/api/access/tailscale`); spawnSync(node, ['-e', x]);")).toBe(false);
    expect(TS_FILE_MARK.test("const p = '/api/access/tailscale';")).toBe(false);
    // Only a path that STARTS with /api/ is skipped (security review 3, I2): a binary under an api folder still marks.
    expect(TS_FILE_MARK.test("execFile('/opt/api/bin/tailscale', ['status']);")).toBe(true);
    expect(TS_FILE_MARK.test("const bin = `/srv/x/api/tailscale`;")).toBe(true);
    expect(TS_FILE_MARK.test("fetch(`${base}/api/access/tailscale`);")).toBe(false);
  });
  test('a member call (deps.execFile) counts, a regex .exec does not, a literal non-Tailscale program passes', () => {
    expect(run(`const b = 'tailscale.exe'; deps.execFile(b, []); /x/.exec(s); execFile('which', ['tailscale']);`)).toEqual(['x.ts execFile(b, [])']);
  });
});
