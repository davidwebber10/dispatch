import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agySignedInWith } from '../../src/setup/detect.js';

// Plan 2026-12-08 Task 13: whether an added Antigravity account is signed in, asked of a FAKE `agy`
// (a shell script) with the account's environment. It prints what agy 1.5.19 prints (setup/detect.ts).

let root: string;
let bin: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-signed-in-'));
  bin = path.join(root, 'agy');
  fs.writeFileSync(bin, [
    '#!/bin/sh',
    '[ "$1" = "models" ] || exit 2',
    'if [ "$HOME" = "/acct/signed" ]; then printf "gemini-3-pro\\tGemini 3 Pro\\n"; exit 0; fi',
    'if [ "$HOME" = "/acct/odd" ]; then echo "something new"; exit 0; fi',
    'echo "Error: Please sign in to view available models." >&2; exit 1',
  ].join('\n'), { mode: 0o755 });
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('agySignedInWith', () => {
  it('reads `agy models` run with the account environment', async () => {
    expect(await agySignedInWith({ HOME: '/acct/signed' }, { bin })).toBe(true);
    expect(await agySignedInWith({ HOME: '/acct/out' }, { bin })).toBe(false);
    expect(await agySignedInWith({ HOME: '/acct/odd' }, { bin })).toBe('unknown');
  });

  it('a CLI that is not there is unknown, never signed in', async () => {
    expect(await agySignedInWith({ HOME: '/acct/signed' }, { bin: path.join(root, 'absent') })).toBe('unknown');
  });
});
