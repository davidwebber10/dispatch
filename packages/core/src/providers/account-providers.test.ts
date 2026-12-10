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

  it('gives a Grok account its own login file (outcome A of the Grok test), and offers "Add account…"', () => {
    // GROK_HOME (review A2): the account's own Grok home with no auth.json, so a wrong assumption fails safe.
    expect(ACCOUNT_PROVIDER_SPECS.grok.env('/d/g')).toEqual({ GROK_AUTH_PATH: '/d/g/auth.json', GROK_HOME: '/d/g/grok-home' });
    expect(ACCOUNT_PROVIDER_SPECS.grok.addable).toBe(true);
    // Config, plugins and sessions stay in the one Grok home: a switch of account keeps the conversation.
    expect(ACCOUNT_PROVIDER_SPECS.grok.resumeSurvivesSwitch).toBe(true);
  });

  it('gives an Antigravity account its folder as HOME; a switch of account starts a new conversation (Task 11 C1 not run)', () => {
    expect(ACCOUNT_PROVIDER_SPECS.agy.env('/d/a')).toEqual({ HOME: '/d/a' });
    expect(ACCOUNT_PROVIDER_SPECS.agy.addable).toBe(true);
    expect(ACCOUNT_PROVIDER_SPECS.agy.resumeSurvivesSwitch).toBe(false);
  });

  it('knows its providers', () => {
    expect(ACCOUNT_PROVIDERS.every(isAccountProvider)).toBe(true);
    expect([isAccountProvider('opencode'), isAccountProvider(undefined), isAccountProvider('claude-code')]).toEqual([false, false, false]);
  });
});
