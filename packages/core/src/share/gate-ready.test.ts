import { describe, expect, test } from 'vitest';
import { GateReadiness } from './gate-ready.js';

describe('GateReadiness (share review 2, L9)', () => {
  test('a CLI process is ready only after its first hook call; a respawn waits again', () => {
    const g = new GateReadiness();
    g.expect('t1');
    expect(g.has('t1')).toBe(false);
    g.seen('t1');
    expect(g.has('t1')).toBe(true);
    g.expect('t1'); // a new process: its hooks must call in again
    expect(g.has('t1')).toBe(false);
    g.seen('t1');
    expect(g.has('t1')).toBe(true);
  });
  test('a hook call from a thread that was never started with the gate does not make it ready', () => {
    const g = new GateReadiness();
    g.seen('t2');
    expect(g.has('t2')).toBe(false);
  });
  test('a Pretty process is ready at its start (mark)', () => {
    const g = new GateReadiness();
    g.mark('t3');
    expect(g.has('t3')).toBe(true);
    g.seen('t3');
    expect(g.has('t3')).toBe(true);
  });
});
