import { describe, expect, it } from 'vitest';
import { featuresOf, isAgentType, isChatThread, hasModeSwitch } from './harnessFeatures';

// The web reads a harness's features, never its name (AGENTS.md, "Harness-neutral features").

describe('harness features in the web', () => {
  it('every agent harness is an agent type; the shell, a file and no type are not', () => {
    for (const t of ['claude-code', 'codex', 'grok', 'opencode', 'antigravity']) expect(isAgentType(t)).toBe(true);
    for (const t of ['shell', 'file', 'browser', undefined]) expect(isAgentType(t)).toBe(false);
  });

  it('a chat thread is any agent thread on the structured (Pretty) transport', () => {
    for (const t of ['claude-code', 'codex', 'grok', 'opencode', 'antigravity']) {
      expect(isChatThread(t, { transport: 'structured' })).toBe(true);
      expect(isChatThread(t, { transport: 'pty' })).toBe(false);
    }
    expect(isChatThread('shell', { transport: 'structured' })).toBe(false);
  });

  it('the CLI ⇄ Pretty switch exists only for a harness with both modes', () => {
    expect(hasModeSwitch('claude-code')).toBe(true);
    expect(hasModeSwitch('codex')).toBe(true);
    for (const t of ['grok', 'opencode', 'antigravity', 'shell', undefined]) expect(hasModeSwitch(t)).toBe(false);
  });

  it('features of an unknown type are all off', () => {
    expect(featuresOf('nope').branch).toBe(false);
    expect(featuresOf(undefined).accounts).toBe(false);
  });
});
