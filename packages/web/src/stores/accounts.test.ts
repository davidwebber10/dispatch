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

describe('threadAccount', () => {
  it('a Grok thread pinned to an added account', () => {
    const view: AccountsView = { ...base, grok: [cli, { id: 'g2', label: 'Second', isCli: false, addedAt: '2026-12-08' }], defaults: { ...base.defaults, grok: 'cli' } };
    expect(threadAccount(view, { type: 'grok', config: { accountId: 'g2' } })).toEqual({ id: 'g2', label: 'Second', pinned: true });
  });

  it('a Grok thread on an older daemon (no grok list) has no account', () => {
    expect(threadAccount(base, { type: 'grok', config: { accountId: 'g2' } })).toBeNull();
  });
});
