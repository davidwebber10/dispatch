import { afterEach, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addressPrivate, fetchDenied, fileToolDenied, globBase, pathDenied } from './gate-rules.js';

let dirs: string[] = [];
afterEach(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); dirs = []; });

/** A fake home with a project inside it, a secret folder, and a symlink out of the project. */
function world() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-home-')));
  dirs.push(home);
  const cwd = path.join(home, 'code', 'app');
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src', 'a.ts'), 'x');
  fs.writeFileSync(path.join(cwd, '.env'), 'KEY=1');
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.git', 'config'), '[remote]');
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), 'k');
  fs.symlinkSync(path.join(home, '.ssh'), path.join(cwd, 'keys'));
  fs.symlinkSync(path.join(home, '.ssh', 'id_ed25519'), path.join(cwd, 'innocent.txt'));
  return { home, cwd, ctx: { cwd, home } };
}

describe('pathDenied: inside the working directory only', () => {
  test('a file inside is allowed, relative or absolute; a file that does not exist yet is judged by its parent', () => {
    const { cwd, ctx } = world();
    expect(pathDenied(path.join(cwd, 'src', 'a.ts'), ctx)).toBeNull();
    expect(pathDenied('src/a.ts', ctx)).toBeNull();
    expect(pathDenied(path.join(cwd, 'src', 'new.ts'), ctx)).toBeNull();
    expect(pathDenied(cwd, ctx)).toBeNull();
  });
  test('outside, .. and ~ are denied', () => {
    const { home, cwd, ctx } = world();
    expect(pathDenied('/etc/passwd', ctx)).toMatch(/inside/);
    expect(pathDenied(path.join(cwd, '..', '..', 'x'), ctx)).toMatch(/inside/);
    expect(pathDenied('../other/file', ctx)).toMatch(/inside/);
    expect(pathDenied('~/.ssh/id_ed25519', ctx)).not.toBeNull();
    expect(pathDenied(path.join(home, '.ssh', 'id_ed25519'), ctx)).not.toBeNull();
  });
  test('M4: a relative path resolves against the session folder (base) when given', () => {
    const { home, cwd, ctx } = world();
    expect(pathDenied('.zsh_history', { ...ctx, base: home })).toMatch(/inside/);
    expect(pathDenied('a.ts', { ...ctx, base: path.join(cwd, 'src') })).toBeNull();
  });
  test('a symlink inside that points outside is followed and denied', () => {
    const { cwd, ctx } = world();
    expect(pathDenied(path.join(cwd, 'keys', 'id_ed25519'), ctx)).not.toBeNull();
    expect(pathDenied(path.join(cwd, 'innocent.txt'), ctx)).not.toBeNull();
  });
  test('the hard deny list holds even inside: .env*, *.pem, *.key, id_*, .git/config, .npmrc, .netrc', () => {
    const { cwd, ctx } = world();
    for (const f of ['.env', '.env.local', 'cert.pem', 'server.key', 'id_rsa', '.git/config', '.npmrc', '.netrc']) {
      expect(pathDenied(path.join(cwd, f), ctx), f).toMatch(/secret/);
    }
    expect(pathDenied(path.join(cwd, '.git', 'HEAD'), ctx)).toBeNull();
  });
  test('a working directory under ~/.dispatch, ~/.claude or ~/.ssh denies everything', () => {
    const { home } = world();
    for (const d of ['.dispatch', '.claude', '.aws', '.config/gcloud', '.docker', 'Library/Keychains']) {
      const cwd = path.join(home, d, 'proj');
      fs.mkdirSync(cwd, { recursive: true });
      expect(pathDenied(path.join(cwd, 'f.txt'), { cwd, home }), d).toMatch(/private/);
    }
  });
  test('no working directory: denied; no path: denied', () => {
    expect(pathDenied('/x', { cwd: null })).toMatch(/working directory/);
    const { ctx } = world();
    expect(pathDenied(undefined, ctx)).toMatch(/no path/);
  });
});

describe('fileToolDenied: where each tool keeps its paths', () => {
  test('Read/Edit/Write file_path, NotebookEdit notebook_path, LS path', () => {
    const { cwd, ctx } = world();
    expect(fileToolDenied('Read', { file_path: '/etc/hosts' }, ctx)).not.toBeNull();
    expect(fileToolDenied('Read', { file_path: path.join(cwd, 'src/a.ts') }, ctx)).toBeNull();
    expect(fileToolDenied('Write', { file_path: '/tmp/x' }, ctx)).not.toBeNull();
    expect(fileToolDenied('NotebookEdit', { notebook_path: '/tmp/x.ipynb' }, ctx)).not.toBeNull();
    expect(fileToolDenied('LS', { path: '/' }, ctx)).not.toBeNull();
    expect(fileToolDenied('LS', {}, ctx)).not.toBeNull();
  });
  test('Grep and Glob: a path or pattern outside is denied', () => {
    const { cwd, ctx } = world();
    expect(fileToolDenied('Grep', { pattern: 'TODO', path: path.join(cwd, 'src') }, ctx)).toBeNull();
    expect(fileToolDenied('Glob', { pattern: '**/*.ts', path: path.join(cwd, 'src') }, ctx)).toBeNull();
    expect(fileToolDenied('Grep', { pattern: 'x', path: '/etc' }, ctx)).not.toBeNull();
    expect(fileToolDenied('Glob', { pattern: '../../**', path: cwd }, ctx)).not.toBeNull();
    expect(fileToolDenied('Grep', { pattern: 'TODO' }, ctx)).toMatch(/path/);
    expect(fileToolDenied('Glob', { pattern: '**/*.ts' }, ctx)).toMatch(/path/);
    expect(fileToolDenied('Glob', { pattern: '/Users/*/.ssh/*' }, ctx)).not.toBeNull();
    expect(fileToolDenied('Grep', { pattern: 'x', glob: '../**/*' }, ctx)).not.toBeNull();
  });
  test('a pattern that names a denied file is denied', () => {
    const { cwd, ctx } = world();
    expect(fileToolDenied('Grep', { pattern: 'KEY', glob: '.env*', path: cwd }, ctx)).not.toBeNull();
    expect(fileToolDenied('Glob', { pattern: '**/*.pem', path: cwd }, ctx)).toMatch(/secret/);
  });
  test('other tools are not file tools', () => {
    expect(fileToolDenied('WebSearch', { query: 'x' }, { cwd: null })).toBeNull();
  });
  test('globBase', () => {
    expect(globBase('src/**/*.ts')).toBe('src');
    expect(globBase('*.ts')).toBe('.');
    expect(globBase('/a/b/*')).toBe('/a/b');
  });
});

describe('security review 2 (Fable): Grep and Glob, the deny list', () => {
  test('L6: more secret files are on the deny list', () => {
    const { cwd, ctx } = world();
    for (const f of ['.dev.vars', 'prod.tfvars', 'terraform.tfstate', 'terraform.tfstate.backup', 'secrets.json', '.pypirc', 'release.jks', 'cert.p12', 'app.keystore', '.netrc', '.npmrc']) {
      expect(pathDenied(path.join(cwd, f), ctx), f).toMatch(/secret/);
    }
  });
  test('H2: Grep accepts only a glob of the form *.ext or **/*.ext with an ext that is not on the deny list', () => {
    const { cwd, ctx } = world();
    const src = path.join(cwd, 'src');
    expect(fileToolDenied('Grep', { pattern: 'KEY', path: src, glob: '*.ts' }, ctx)).toBeNull();
    expect(fileToolDenied('Grep', { pattern: 'KEY', path: cwd, glob: '**/*.ts' }, ctx)).toBeNull();
    for (const g of ['.en?', '.[e]nv*', '*.{pe}m', 'i[d]_*', '.env', '*.pem', '**/*.key', '*.tfvars', '*.p12', '*.env', 'src/*.ts', '*', '**/*', '*.t?', '*.[t]s', '*.{ts,js}', 'a*.ts', '**/.*']) {
      expect(fileToolDenied('Grep', { pattern: 'KEY', path: src, glob: g }, ctx), g).not.toBeNull();
    }
  });
  test('H2: Glob accepts only a pattern of the form *.ext or **/*.ext', () => {
    const { cwd, ctx } = world();
    expect(fileToolDenied('Glob', { pattern: '**/*.ts', path: cwd }, ctx)).toBeNull();
    for (const g of ['**/.en?', 'src/**/*.ts', '**/*', '*.pem', '**/id_*']) {
      expect(fileToolDenied('Glob', { pattern: g, path: cwd }, ctx), g).not.toBeNull();
    }
  });
  test('H2: Grep with no glob is refused when the search root holds a deny-listed file (top level only)', () => {
    const { cwd, ctx } = world();
    expect(fileToolDenied('Grep', { pattern: 'KEY', path: cwd }, ctx)).toMatch(/secret/); // cwd holds .env
    expect(fileToolDenied('Grep', { pattern: 'KEY', path: path.join(cwd, 'src') }, ctx)).toBeNull();
    expect(fileToolDenied('Grep', { pattern: 'KEY', path: path.join(cwd, 'src', 'a.ts') }, ctx)).toBeNull();
    expect(fileToolDenied('Grep', { pattern: 'KEY', path: '/etc' }, ctx)).not.toBeNull();
  });
});

describe('WebFetch: public hosts only', () => {
  const ctx = (addrs: Record<string, string[]> = {}) => ({ ownHosts: ['davids-mac'], ownPorts: [3456], lookup: async (h: string) => { if (!(h in addrs)) throw new Error('NXDOMAIN'); return addrs[h]; } });

  test('a public host that resolves to a public address is allowed', async () => {
    expect(await fetchDenied('https://example.com/a', ctx({ 'example.com': ['93.184.215.14'] }))).toBeNull();
  });
  test('IP literals (any form), localhost, .local, .ts.net, single labels and this computer are denied without DNS', async () => {
    const c = ctx();
    for (const u of ['http://127.0.0.1/', 'http://[::1]/', 'http://2130706433/', 'http://0x7f000001/', 'http://10.0.0.1/', 'http://100.100.1.1/',
      'http://localhost:3456/', 'http://foo.localhost/', 'http://printer.local/', 'https://mac.tail1234.ts.net/', 'http://intranet/', 'http://davids-mac/', 'http://davids-mac.local/']) {
      expect(await fetchDenied(u, c), u).not.toBeNull();
    }
  });
  test('a name that resolves to a private, loopback, link-local or CGNAT address is denied', async () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '192.168.1.5', '172.20.0.1', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
      expect(await fetchDenied('https://evil.example/', ctx({ 'evil.example': ['93.184.215.14', a] })), a).toMatch(/private/);
    }
  });
  test('no URL, a bad URL, another scheme, credentials in the URL, a port of this daemon, or no DNS answer: denied', async () => {
    const c = ctx({ 'example.com': ['93.184.215.14'] });
    expect(await fetchDenied(undefined, c)).not.toBeNull();
    expect(await fetchDenied('not a url', c)).not.toBeNull();
    expect(await fetchDenied('file:///etc/passwd', c)).not.toBeNull();
    expect(await fetchDenied('https://u:p@example.com/', c)).not.toBeNull();
    expect(await fetchDenied('https://example.com:3456/', c)).not.toBeNull();
    expect(await fetchDenied('https://nx.example/', c)).toMatch(/resolve/);
  });
  test('addressPrivate', () => {
    expect(addressPrivate('8.8.8.8')).toBe(false);
    expect(addressPrivate('2606:4700::1111')).toBe(false);
    expect(addressPrivate('100.127.255.255')).toBe(true);
    expect(addressPrivate('0.0.0.0')).toBe(true);
    expect(addressPrivate('not-an-ip')).toBe(true);
  });
});
