import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agyCommand, agyKnownLocations, findAgy } from '../../src/setup/agy-path.js';
import { resolveBin } from '../../src/setup/detect.js';
import { antigravityProvider } from '../../src/providers/antigravity.js';

// The suite's HOME is a throwaway folder (tests/harness/isolated-home.ts).
const [managed, official] = agyKnownLocations();
const put = (file: string, mode = 0o755) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '#!/bin/sh\necho 1.5.18\n', { mode });
  fs.chmodSync(file, mode);
};
afterEach(() => { for (const f of [managed, official]) fs.rmSync(f, { force: true }); });

describe('agy by its full path', () => {
  it('looks under the home folder: the app install first, then Google’s', () => {
    expect(agyKnownLocations('/h')).toEqual(['/h/.dispatch/tools/bin/agy', '/h/.local/bin/agy']);
    expect(managed.startsWith(os.homedir())).toBe(true);
  });

  it('takes a known install over one on PATH, for the check and for a thread', async () => {
    put(official);
    expect(findAgy()).toBe(official);
    expect(await resolveBin('agy')).toBe(official); // the suite also has a stub `agy` first on PATH
    expect(antigravityProvider.buildStructuredCommand!({ workDir: '/p' }).command).toBe(official);
    put(managed);
    expect(await resolveBin('agy')).toBe(managed);
    expect(agyCommand()).toBe(managed);
  });

  it('skips a file that cannot run, and a folder', () => {
    put(official, 0o644);
    fs.mkdirSync(managed, { recursive: true });
    expect(findAgy()).toBeNull();
    fs.rmSync(managed, { recursive: true });
  });

  it('falls back to PATH when no known place has it', async () => {
    expect(agyCommand()).toBe('agy');
    expect(await resolveBin('agy')).toMatch(/\/bin\/agy$/); // the stub on PATH
  });
});
