// A workload of a hosted box with privilege separation that sends NO key cannot start a turn as the
// person. sessions/turn-source.ts maps a request whose principal is `none` with `source: "user"` to the
// `user` turn source (on a desktop install that request is the owner's own page on loopback). On a
// separated box the box gate refuses every keyless request from inside the box before any route, so
// POST /api/terminals/:id/message never sees a `none` principal from a workload.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { setPrivsepForTest } from '../../src/privsep/config.js';
import { closeKits, kit } from '../daemon/kit.js';

const BOX_TOKEN = 'inbound-box-token-for-the-test';

describe('a keyless workload request on a separated box', () => {
  let home = '';
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keyless-workload-')));
    // This test's own uid stands in for the agent user (the daemon writes key files for it).
    setPrivsepForTest({
      agentUid: process.getuid?.() ?? 1000, agentGid: process.getgid?.() ?? 1000, stateDir: path.join(home, 'state'),
      agentRunDir: path.join(home, 'run'), agentDataDir: path.join(home, '.dispatch'), agentHome: home,
    });
  });
  afterEach(() => { closeKits(); setPrivsepForTest(undefined); fs.rmSync(home, { recursive: true, force: true }); });

  test('never reaches POST /message (so it is never `none` with source "user")', async () => {
    const k = kit({ auth: 'gate', env: { DISPATCH_BOX_TOKEN: BOX_TOKEN, DISPATCH_PROFILE: 'developer' } });
    sessionsDb.create(k.db, { id: 'P', provider: 'claude-code', name: 'proj', workingDir: k.dir });
    terminalsDb.create(k.db, { id: 'T', sessionId: 'P', type: 'claude-code', label: 'T', config: { transport: 'structured' } });
    const port = await k.port();
    const send = (headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}/api/terminals/T/message`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ content: 'as the person', source: 'user' }),
    });
    const before = k.manager.sent?.length ?? 0;

    // From inside the box: loopback, and one of the box's own addresses. No key, the box token, a bearer token.
    const own = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
    for (const address of ['127.0.0.1', '::1', ...(own ? [own] : [])]) {
      k.peer.address = address;
      expect((await send()).status, `no credential from ${address}`).toBe(401);
      expect((await send({ 'x-dispatch-box-token': BOX_TOKEN })).status, `the box token from ${address}`).toBe(401);
      expect((await send({ authorization: `Bearer ${BOX_TOKEN}` })).status, `the box token as a bearer from ${address}`).toBe(401);
    }
    expect(k.manager.sent?.length ?? 0).toBe(before);

    // The control: the same request from outside the box (the router) with the box token is the owner.
    k.peer.address = '10.20.30.40';
    expect((await send()).status).toBe(401);
    expect((await send({ 'x-dispatch-box-token': BOX_TOKEN })).status).not.toBe(401);
  });
});
