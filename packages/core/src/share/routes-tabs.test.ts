// The publish route's key rule (share tabs, Fable review item 3): a thread key publishes for its own thread only.
import { describe, expect, test } from 'vitest';
import { ownThreadRule } from './routes.js';

const req = (terminalId: string) => ({ params: { terminalId } }) as never;
const ctx = (terminalId: string) => ({ principal: { kind: 'thread', terminalId }, caller: { terminalId }, plugin: null, scope: null }) as never;

describe('ownThreadRule', () => {
  test('its own thread passes; another thread is 403', () => {
    expect(ownThreadRule(req('t1'), ctx('t1'))).toEqual({ ok: true });
    expect(ownThreadRule(req('t2'), ctx('t1'))).toMatchObject({ ok: false, status: 403 });
  });
});
