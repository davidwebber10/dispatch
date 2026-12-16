import { describe, it, expect } from 'vitest';
import { accountProviderOf, canAddAccount, threadAccount } from './accounts';
import type { AccountsView } from '../api/types';

const cli = { id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null };
const base: AccountsView = { claude: [cli], codex: [cli], defaults: { claude: 'cli', codex: 'cli' } as AccountsView['defaults'] };

describe('the account provider of a thread type', () => {
  it('maps the six types as the core table does', () => {
    expect(['claude-code', 'codex', 'grok', 'antigravity', 'opencode', 'shell'].map(accountProviderOf)).toEqual(['claude', 'codex', 'grok', 'agy', null, null]);
  });
});

describe('canAddAccount', () => {
  it('an older daemon (no addable) takes new Claude and Codex accounts only', () => {
    expect((['claude', 'codex', 'grok', 'agy'] as const).map((p) => canAddAccount(base, p))).toEqual([true, true, false, false]);
  });

  it('follows the daemon list when it sends one', () => {
    expect(canAddAccount({ ...base, grok: [cli], addable: ['claude', 'codex', 'grok'] }, 'grok')).toBe(true);
    expect(canAddAccount({ ...base, addable: ['claude'] }, 'codex')).toBe(false);
    expect(canAddAccount(null, 'claude')).toBe(false);
  });
});

// Codex Pretty threads share one process, which has one login: the CLI's own (`features.sharedPrettyProcess`).
describe('threadAccount of a Codex Pretty thread', () => {
  const cli = { id: 'cli', label: 'CLI login', isCli: true, addedAt: null };
  const work = { id: 'cx2', label: 'Work', isCli: false, addedAt: '2026-11-06' };
  const codexView = (def: string) => ({ claude: [cli, work], codex: [cli, work], defaults: { claude: 'cli', codex: def } }) as any;
  const pretty = { transport: 'structured' };

  it('is the CLI login, whatever the thread or the default names', () => {
    expect(threadAccount(codexView('cli'), { type: 'codex', config: { ...pretty, accountId: 'cx2' } })).toMatchObject({ id: 'cli', label: 'CLI login' });
    expect(threadAccount(codexView('cx2'), { type: 'codex', config: pretty })).toEqual({ id: 'cli', label: 'CLI login', pinned: true });
    expect(threadAccount(codexView('cli'), { type: 'codex', config: pretty })).toEqual({ id: 'cli', label: 'CLI login', pinned: false });
  });

  it('with Codex Pretty off on the server the thread runs in the CLI, so it shows the account it names', () => {
    const off = { ...codexView('cli'), prettyOnCliLogin: [] };
    const on = { ...codexView('cli'), prettyOnCliLogin: ['codex'] };
    const tab = { type: 'codex' as const, config: { ...pretty, accountId: 'cx2' } };
    expect(threadAccount(off, tab)).toEqual({ id: 'cx2', label: 'Work', pinned: true });
    expect(threadAccount(on, tab)).toMatchObject({ id: 'cli' });
  });

  it('a CLI-mode Codex thread and a Claude Pretty thread keep the account they name', () => {
    expect(threadAccount(codexView('cli'), { type: 'codex', config: { accountId: 'cx2' } })).toEqual({ id: 'cx2', label: 'Work', pinned: true });
    expect(threadAccount(codexView('cli'), { type: 'claude-code', config: { ...pretty, accountId: 'cx2' } })).toEqual({ id: 'cx2', label: 'Work', pinned: true });
  });
});

describe('threadAccount', () => {
  it('a Grok thread pinned to an added account', () => {
    const view: AccountsView = { ...base, grok: [cli, { id: 'g2', label: 'Second', isCli: false, addedAt: '2026-12-08' }], defaults: { ...base.defaults, grok: 'cli' } };
    expect(threadAccount(view, { type: 'grok', config: { accountId: 'g2' } })).toEqual({ id: 'g2', label: 'Second', pinned: true });
  });

  it('a Grok thread on an older daemon (no grok list) has no account', () => {
    expect(threadAccount(base, { type: 'grok', config: { accountId: 'g2' } })).toBeNull();
  });
});
