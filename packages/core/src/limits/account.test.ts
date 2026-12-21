import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { claudeAccountId, codexAccountId, tokenAccountId, codexLoginChangedAt, claudePlanName } from './account.js';

describe('account ids', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-'));
  it('reads the Claude account uuid and follows a switch', () => {
    const f = path.join(home, '.claude.json');
    fs.writeFileSync(f, JSON.stringify({ oauthAccount: { accountUuid: 'u-1' } }));
    expect(claudeAccountId({}, home)).toBe('u-1');
    fs.writeFileSync(f, JSON.stringify({ oauthAccount: { accountUuid: 'u-2', pad: 'x' } }));
    expect(claudeAccountId({}, home)).toBe('u-2');
  });
  it('a switch of organization by the same person is a new account (personal Ultra to Team)', () => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-org-'));
    const f = path.join(h, '.claude.json');
    fs.writeFileSync(f, JSON.stringify({ oauthAccount: { accountUuid: 'u-1', organizationUuid: 'org-personal' } }));
    expect(claudeAccountId({}, h)).toBe('u-1:org-personal');
    fs.writeFileSync(f, JSON.stringify({ oauthAccount: { accountUuid: 'u-1', organizationUuid: 'org-team', pad: 'xx' } }));
    expect(claudeAccountId({}, h)).toBe('u-1:org-team');
  });
  it('honors CLAUDE_CONFIG_DIR and CODEX_HOME, and returns "" when unreadable', () => {
    const cfg = path.join(home, 'cfg'); fs.mkdirSync(cfg);
    fs.writeFileSync(path.join(cfg, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'a@b.c' } }));
    expect(claudeAccountId({ CLAUDE_CONFIG_DIR: cfg }, home)).toBe('a@b.c');
    fs.mkdirSync(path.join(home, 'cx')); fs.writeFileSync(path.join(home, 'cx', 'auth.json'), JSON.stringify({ tokens: { account_id: 'cx-1' } }));
    expect(codexAccountId({ CODEX_HOME: path.join(home, 'cx') }, home)).toBe('cx-1');
    expect(codexAccountId({}, path.join(home, 'none'))).toBe('');
  });
  it('a headless token is the account (hashed, never raw), and a new token is a new account', () => {
    const a = tokenAccountId('secret-token-1');
    expect(a).toMatch(/^token:[0-9a-f]{16}$/);
    expect(a).not.toContain('secret');
    expect(tokenAccountId('secret-token-2')).not.toBe(a);
    expect(tokenAccountId(null)).toBe('');
  });
  it('reports when the Codex login file last changed, 0 when it is missing', () => {
    fs.mkdirSync(path.join(home, 'cx2'), { recursive: true }); fs.writeFileSync(path.join(home, 'cx2', 'auth.json'), '{}');
    expect(codexLoginChangedAt({ CODEX_HOME: path.join(home, 'cx2') }, home)).toBeGreaterThan(0);
    expect(codexLoginChangedAt({}, path.join(home, 'none'))).toBe(0);
  });
});

describe('claudePlanName (plan 2026-12-21, 2.5)', () => {
  it('reads planDisplayName, else the organization type; "" when the file cannot be read; kept apart from the account id', () => {
    const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-plan-'));
    const f = path.join(cfg, '.claude.json');
    fs.writeFileSync(f, JSON.stringify({ oauthAccount: { accountUuid: 'p1', planDisplayName: 'Ultra', organizationType: 'claude_max' } }));
    // Both reads of the one file, in either order: each keeps its own cached answer.
    expect(claudeAccountId({ CLAUDE_CONFIG_DIR: cfg })).toBe('p1');
    expect(claudePlanName({ CLAUDE_CONFIG_DIR: cfg })).toBe('Ultra');
    expect(claudeAccountId({ CLAUDE_CONFIG_DIR: cfg })).toBe('p1');
    fs.writeFileSync(f, JSON.stringify({ oauthAccount: { accountUuid: 'p1', organizationType: 'claude_team' } }));
    expect(claudePlanName({ CLAUDE_CONFIG_DIR: cfg })).toBe('Team');
    fs.writeFileSync(f, '{ half written');
    expect(claudePlanName({ CLAUDE_CONFIG_DIR: cfg })).toBe('');
    expect(claudePlanName({ CLAUDE_CONFIG_DIR: path.join(cfg, 'none') })).toBe('');
  });
});
