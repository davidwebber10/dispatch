// The share wire protocol has ONE source of truth: services/lookwith/src/protocol.ts.
// The daemon keeps a byte-identical copy; this test fails when the two differ.
import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');

describe('share protocol copy', () => {
  test('packages/core/src/share/protocol.ts is byte-identical to services/lookwith/src/protocol.ts', () => {
    const source = fs.readFileSync(path.join(repo, 'services/lookwith/src/protocol.ts'));
    const copy = fs.readFileSync(path.join(here, 'protocol.ts'));
    expect(copy.equals(source)).toBe(true);
  });
});
