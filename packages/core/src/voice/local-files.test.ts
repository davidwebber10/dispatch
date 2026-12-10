import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listFiles, readFile, type LocalFilesOptions } from './local-files.js';
import { defaultSecretRoots } from '../files/secret-paths.js';

let home: string;
let o: LocalFilesOptions;
beforeAll(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'voice-files-')));
  const sites = path.join(home, 'Sites', 'shop');
  fs.mkdirSync(path.join(sites, 'src'), { recursive: true });
  fs.mkdirSync(path.join(sites, '.git'), { recursive: true });
  fs.mkdirSync(path.join(sites, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(sites, 'README.md'), '# Shop\nThe store.');
  fs.writeFileSync(path.join(sites, '.env'), 'STRIPE_KEY=x');
  fs.writeFileSync(path.join(sites, '.git', 'config'), '[remote]');
  fs.writeFileSync(path.join(sites, 'logo.bin'), Buffer.from([1, 0, 2]));
  fs.mkdirSync(path.join(home, 'Documents'), { recursive: true });
  fs.mkdirSync(path.join(home, 'Private'), { recursive: true });
  fs.writeFileSync(path.join(home, 'Private', 'notes.txt'), 'private');
  fs.symlinkSync(path.join(home, 'Private', 'notes.txt'), path.join(sites, 'link.txt'));
  fs.mkdirSync(path.join(home, '.dispatch'), { recursive: true });
  o = { home, roots: [path.join(home, 'Sites'), path.join(home, 'Documents')], secretRoots: defaultSecretRoots(path.join(home, '.dispatch'), home) };
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

describe('voice local files', () => {
  it('lists a folder, folders first, with no secret, dot or build folder', () => {
    const r = listFiles(o, '~/Sites/shop');
    expect(r).toMatchObject({ found: true, entries: ['src/', 'link.txt', 'logo.bin', 'README.md'] });
  });

  it('reads a text file, by a path relative to Sites too', async () => {
    expect(await readFile(o, 'shop/README.md')).toMatchObject({ found: true, untrusted_text: '# Shop\nThe store.' });
  });

  it('refuses a key file, the inside of .git, a binary file and a path outside the roots', async () => {
    expect(await readFile(o, '~/Sites/shop/.env')).toMatchObject({ found: false, say: expect.stringMatching(/credentials/) });
    expect(await readFile(o, '~/Sites/shop/.git/config')).toMatchObject({ found: false });
    expect(await readFile(o, '~/Sites/shop/logo.bin')).toMatchObject({ found: false, say: 'That is not a text file.' });
    expect(await readFile(o, '~/Private/notes.txt')).toMatchObject({ found: false, say: expect.stringMatching(/only under/) });
    expect(await readFile(o, '/etc/hosts')).toMatchObject({ found: false });
  });

  it('follows a symbolic link to its real place, and refuses it outside the roots', async () => {
    expect(await readFile(o, '~/Sites/shop/link.txt')).toMatchObject({ found: false, say: expect.stringMatching(/only under/) });
  });
});
