import { describe, expect, it } from 'vitest';
import { HARNESSES, harnessFeatures, NO_FEATURES } from '../../src/providers/catalog.js';
import { harnessCapabilities, COORDINATOR_CAPABLE_HARNESSES } from '../../src/providers/capabilities.js';
import { getProvider } from '../../src/providers/registry.js';
import { threadHarnessCapabilities } from '../../src/sessions/harness-capabilities.js';

// One feature table per harness (catalog.ts `features`), read by the daemon and the web alike.
// A view never tests a harness name; it reads these flags (AGENTS.md, "Harness-neutral features").

const agents = HARNESSES.filter((h) => h.provider !== null);

describe('harness features', () => {
  it('every harness has a features row; the plain shell has none of them', () => {
    for (const h of HARNESSES) expect(h.features).toBeDefined();
    expect(harnessFeatures('shell')).toEqual(NO_FEATURES);
  });

  it('an unknown type, null and undefined have no features', () => {
    expect(harnessFeatures('nope')).toEqual(NO_FEATURES);
    expect(harnessFeatures(null)).toEqual(NO_FEATURES);
    expect(harnessFeatures(undefined)).toEqual(NO_FEATURES);
  });

  it('branch equals the provider having a fork command', () => {
    for (const h of agents) expect([h.type, h.features.branch]).toEqual([h.type, !!getProvider(h.type).buildBranchCommand]);
  });

  it('the capability probe reads resume and coordinator from the table', () => {
    for (const c of harnessCapabilities()) {
      if (c.type === 'shell') continue;
      expect([c.type, c.capabilities.resume]).toEqual([c.type, harnessFeatures(c.type).resume]);
    }
    expect([...COORDINATOR_CAPABLE_HARNESSES].sort()).toEqual(agents.filter((h) => h.features.coordinator).map((h) => h.type).sort());
  });

  it('the daemon pages a REST history only for a harness that has a pageable one', () => {
    for (const h of agents) expect([h.type, threadHarnessCapabilities(h.type).restPageable]).toEqual([h.type, h.features.pageableHistory]);
  });

  it('a harness that signs in with an API key has no login to check', () => {
    expect(agents.filter((h) => h.features.signIn === 'api-key').map((h) => h.type)).toEqual(['opencode']);
  });

  it('the values of today (a new harness adds its own row, no view changes)', () => {
    const pick = (k: keyof typeof NO_FEATURES) => agents.filter((h) => h.features[k] === true).map((h) => h.type);
    expect(pick('branch')).toEqual(['claude-code', 'codex', 'grok']);
    expect(pick('resume')).toEqual(['claude-code', 'codex']);
    expect(pick('resumesTurn')).toEqual(['claude-code', 'codex']);
    expect(pick('shareInteract')).toEqual(['claude-code']);
    expect(pick('accounts')).toEqual(['claude-code', 'codex', 'grok', 'antigravity']);
    expect(pick('accountSwitchResumes')).toEqual(['claude-code', 'grok']);
    expect(pick('sharedPrettyProcess')).toEqual(['codex']);
    expect(pick('usageLimits')).toEqual(['claude-code', 'codex', 'antigravity']);
    expect(pick('automations')).toEqual(['claude-code', 'codex']);
    expect(pick('compact')).toEqual(['claude-code', 'codex']);
    expect(pick('slashPassthrough')).toEqual(['claude-code', 'grok', 'opencode', 'antigravity']);
    const by = (k: 'models' | 'effort') => Object.fromEntries(agents.map((h) => [h.type, h.features[k]]));
    expect(by('models')).toEqual({ 'claude-code': 'catalog', codex: 'cli', grok: 'catalog', opencode: 'curated', antigravity: 'catalog' });
    expect(by('effort')).toEqual({ 'claude-code': 'fixed', codex: 'per-model', grok: 'none', opencode: 'none', antigravity: 'none' });
  });
});
