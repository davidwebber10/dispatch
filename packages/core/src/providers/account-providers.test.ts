import { describe, it, expect } from 'vitest';
import { AGENT_TYPES } from './agent-types.js';
import { ACCOUNT_PROVIDERS, ACCOUNT_PROVIDER_SPECS, accountProviderOfType, isAccountProvider } from './account-providers.js';

describe('the account provider table', () => {
  it('maps a terminal type to its account provider', () => {
    expect(['claude-code', 'codex', 'grok', 'antigravity', 'opencode', 'shell'].map(accountProviderOfType)).toEqual(['claude', 'codex', 'grok', 'agy', null, null]);
  });

  it("every spec's type is an agent type", () => {
    for (const p of ACCOUNT_PROVIDERS) expect(AGENT_TYPES).toContain(ACCOUNT_PROVIDER_SPECS[p].type);
  });

  it('has one folder for each provider that keeps a login folder', () => {
    expect(ACCOUNT_PROVIDERS.map((p) => ACCOUNT_PROVIDER_SPECS[p].folder)).toEqual([null, 'codex-accounts', 'grok-accounts', 'agy-accounts']);
  });

  it('gives a Codex account its CODEX_HOME', () => {
    expect(ACCOUNT_PROVIDER_SPECS.codex.env('/d/x')).toEqual({ CODEX_HOME: '/d/x' });
  });

  it('knows its providers', () => {
    expect(ACCOUNT_PROVIDERS.every(isAccountProvider)).toBe(true);
    expect([isAccountProvider('opencode'), isAccountProvider(undefined), isAccountProvider('claude-code')]).toEqual([false, false, false]);
  });
});
