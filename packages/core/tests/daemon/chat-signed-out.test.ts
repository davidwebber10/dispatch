// The production wiring of Chat's sign-in record (buildDaemon): a thread that Chat started and that
// fails on its login is recorded; an ordinary thread is not; a sign-in of the account clears it.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { closeKits, kit } from './kit.js';

afterEach(() => { closeKits(); });

function seed(k: ReturnType<typeof kit>, id: string, origin?: string) {
  if (!sessionsDb.getById(k.db, 'p1')) sessionsDb.create(k.db, { id: 'p1', provider: 'claude-code', name: 'Project', workingDir: k.dir });
  terminalsDb.create(k.db, { id, sessionId: 'p1', type: 'claude-code', label: `Thread ${id}`, config: { transport: 'structured', accountId: 'cli', ...(origin ? { origin } : {}) } });
}
const AUTH = { type: 'system', subtype: 'auth_required', provider: 'claude', accountId: 'cli', reason: 'The login expired', detail: 'Failed to authenticate', at: 1 };

describe('Chat\'s sign-in record in the daemon', () => {
  test('a Chat thread that fails on its login is recorded; an ordinary one is not', () => {
    const k = kit();
    seed(k, 'chat1', 'endless');
    seed(k, 'own1');
    k.manager.emit('auth-required', 'chat1', AUTH);
    k.manager.emit('auth-required', 'own1', AUTH);
    expect(k.daemon.services.endless.signedOut.list()).toEqual([expect.objectContaining({ provider: 'claude', accountId: 'cli', threads: [{ id: 'chat1', label: 'Thread chat1', sessionId: 'p1' }] })]);
  });

  test('a full sign-in of the account (its own folder) marks it signed in, and keeps the thread to restart', async () => {
    const k = kit();
    seed(k, 'chat1', 'endless');
    k.manager.emit('auth-required', 'chat1', { ...AUTH, accountId: 'team' });
    const folder = path.join(k.dir, 'claude-accounts', 'team');
    fs.mkdirSync(folder, { recursive: true });
    await k.daemon.services.claudeLogin.onAccountConfigDir!({ id: 'team', label: 'Team', configDir: folder, status: { loggedIn: true } as never });
    expect(k.daemon.services.endless.signedOut.list()).toEqual([expect.objectContaining({ accountId: 'team', signedOut: false, threads: [expect.objectContaining({ id: 'chat1' })] })]);
  });
});
