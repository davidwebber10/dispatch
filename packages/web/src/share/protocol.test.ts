import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// The wire protocol has one source of truth: services/lookwith/src/protocol.ts. This copy must stay
// byte-identical (docs/superpowers/specs/2026-12-01-share-thread-design.md, Protocol).
describe('share protocol copy', () => {
  it('equals the relay source byte for byte', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../../../services/lookwith/src/protocol.ts'));
    const copy = fs.readFileSync(path.resolve(__dirname, 'protocol.ts'));
    expect(copy.equals(source)).toBe(true);
  });
});
