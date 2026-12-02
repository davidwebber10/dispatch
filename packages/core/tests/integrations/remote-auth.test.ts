import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  validateRemoteAuth, normalizeRemoteAuth, mcpRemoteArgs, serverUrlHash, mcpRemoteConfigDir,
  readSignIn, toolHidden, filterHiddenTools,
} from '../../src/integrations/remote-auth.js';

const md5 = (s: string) => crypto.createHash('md5').update(s).digest('hex');

describe('remote sign-in settings', () => {
  it('accepts an empty or full setting and refuses bad values', () => {
    expect(validateRemoteAuth(undefined)).toBeNull();
    expect(validateRemoteAuth(null)).toBeNull();
    expect(validateRemoteAuth({ oauth: true, clientId: 'abc-123', clientSecret: '${MY_CLIENT_SECRET}', scopes: 'read:a read:b', callbackPort: 40123, hiddenTools: ['delete*', 'send_message'] })).toBeNull();
    expect(validateRemoteAuth('x')).toMatch(/object/);
    expect(validateRemoteAuth({ clientSecret: 'plain-text-secret' })).toMatch(/\$\{NAME\}/);
    expect(validateRemoteAuth({ clientSecret: 'Bearer ${X}' })).toMatch(/\$\{NAME\}/);
    expect(validateRemoteAuth({ clientSecret: '${A}' })).toMatch(/client id/i);
    expect(validateRemoteAuth({ clientId: 'has space' })).toMatch(/client id/i);
    expect(validateRemoteAuth({ callbackPort: 80 })).toMatch(/port/i);
    expect(validateRemoteAuth({ callbackPort: 70000 })).toMatch(/port/i);
    expect(validateRemoteAuth({ callbackPort: '4000' })).toMatch(/port/i);
    expect(validateRemoteAuth({ scopes: 'a\nb' })).toMatch(/scope/i);
    expect(validateRemoteAuth({ hiddenTools: 'x' })).toMatch(/hidden tools/i);
    expect(validateRemoteAuth({ hiddenTools: ['ok', 'has space'] })).toMatch(/hidden tool/i);
    expect(validateRemoteAuth({ hiddenTools: ['--silent'] })).toMatch(/hidden tool/i);
    expect(validateRemoteAuth({ hiddenTools: ['-x'] })).toMatch(/hidden tool/i);
    expect(validateRemoteAuth({ oauth: 'yes' })).toMatch(/oauth/i);
    expect(validateRemoteAuth({ other: 1 })).toMatch(/unknown/i);
  });

  it('normalizes: drops empty parts, trims, keeps the scope text as typed (mcp-remote compares it exactly)', () => {
    expect(normalizeRemoteAuth(null)).toBeNull();
    expect(normalizeRemoteAuth({})).toBeNull();
    expect(normalizeRemoteAuth({ oauth: false, clientId: ' ', scopes: '', hiddenTools: [] })).toBeNull();
    expect(normalizeRemoteAuth({ oauth: true, clientId: ' id ', scopes: ' a  b ', hiddenTools: [' x ', ''] }))
      .toEqual({ oauth: true, clientId: 'id', scopes: 'a  b', hiddenTools: ['x'] });
  });
});

describe('mcp-remote arguments', () => {
  it('a plain row: the url and its headers, the same as before', () => {
    expect(mcpRemoteArgs('https://mcp.example.com/mcp', { 'X-Team': 'eng' }, null)).toEqual(['https://mcp.example.com/mcp', '--header', 'X-Team:eng']);
  });

  it('puts the callback port right after the url, the client as JSON with the secret as a ${NAME} template, scopes as metadata, and each hidden tool', () => {
    const args = mcpRemoteArgs('https://mcp.example.com/mcp', {}, {
      oauth: true, clientId: 'client-1', clientSecret: '${EXAMPLE_SECRET}', scopes: 'read:x offline_access', callbackPort: 41234, hiddenTools: ['delete*', 'send'],
    });
    expect(args).toEqual([
      'https://mcp.example.com/mcp', '41234',
      '--static-oauth-client-info', JSON.stringify({ client_id: 'client-1', client_secret: '${EXAMPLE_SECRET}' }),
      '--static-oauth-client-metadata', JSON.stringify({ scope: 'read:x offline_access' }),
      '--ignore-tool', 'delete*', '--ignore-tool', 'send',
    ]);
    // Never a resolved secret: only the template goes on the command line.
    expect(args.join(' ')).not.toMatch(/secret-value/);
  });

  it('a sign-in run waits longer for the person in the browser', () => {
    expect(mcpRemoteArgs('https://mcp.example.com/mcp', {}, { oauth: true }, { authTimeoutSec: 300 })).toEqual(['https://mcp.example.com/mcp', '--auth-timeout', '300']);
  });
});

describe('the token file rule (pinned to mcp-remote 0.14.3)', () => {
  it('hashes the url alone, or the url and the header templates in sorted key order', () => {
    expect(serverUrlHash('https://mcp.example.com/mcp', {})).toBe(md5('https://mcp.example.com/mcp'));
    expect(serverUrlHash('https://mcp.example.com/mcp', { 'X-Team': 'eng', Authorization: 'Bearer ${T}' }))
      .toBe(md5('https://mcp.example.com/mcp|{"Authorization":"Bearer ${T}","X-Team":"eng"}'));
    // mcp-remote reads "--header K: v" with the space after the colon dropped.
    expect(serverUrlHash('https://mcp.example.com/mcp', { K: '  v' })).toBe(md5('https://mcp.example.com/mcp|{"K":"v"}'));
  });

  it('a header value with a line break is not part of the hash (mcp-remote does not parse it)', () => {
    expect(serverUrlHash('https://mcp.example.com/mcp', { K: 'a\nb' })).toBe(md5('https://mcp.example.com/mcp'));
  });

  it('the folder is MCP_REMOTE_CONFIG_DIR or ~/.mcp-auth, then mcp-remote-v1', () => {
    expect(mcpRemoteConfigDir({ MCP_REMOTE_CONFIG_DIR: '/x/y' }, '/home/a')).toBe(path.join('/x/y', 'mcp-remote-v1'));
    expect(mcpRemoteConfigDir({}, '/home/a')).toBe(path.join('/home/a', '.mcp-auth', 'mcp-remote-v1'));
  });

  describe('readSignIn', () => {
    let dir: string;
    const url = 'https://mcp.example.com/mcp';
    const file = () => path.join(dir, `${serverUrlHash(url, {})}_tokens.json`);
    const write = (t: Record<string, unknown>) => fs.writeFileSync(file(), JSON.stringify(t), { mode: 0o600 });
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-auth-')); });
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    it('no file: needs a sign-in', () => {
      expect(readSignIn(url, {}, null, dir).state).toBe('needs_sign_in');
    });
    it('a live token, or an expired one with a refresh token: signed in', () => {
      const now = 1_000_000_000_000;
      write({ access_token: 'a', token_type: 'Bearer', expires_at: now + 3_600_000 });
      expect(readSignIn(url, {}, null, dir, now)).toMatchObject({ state: 'signed_in', expiresAt: now + 3_600_000 });
      write({ access_token: 'a', token_type: 'Bearer', expires_at: now - 1, refresh_token: 'r' });
      expect(readSignIn(url, {}, null, dir, now).state).toBe('signed_in');
    });
    it('an expired token (inside the 60 s margin) with no refresh token: needs a sign-in', () => {
      const now = 1_000_000_000_000;
      write({ access_token: 'a', token_type: 'Bearer', expires_at: now + 30_000 });
      expect(readSignIn(url, {}, null, dir, now)).toMatchObject({ state: 'needs_sign_in', reason: 'expired' });
    });
    it('the pinned scopes changed since the sign-in: needs a sign-in', () => {
      write({ access_token: 'a', token_type: 'Bearer', refresh_token: 'r', requested_scope: 'read:a' });
      expect(readSignIn(url, {}, { scopes: 'read:a' }, dir).state).toBe('signed_in');
      expect(readSignIn(url, {}, { scopes: 'read:a write:a' }, dir)).toMatchObject({ state: 'needs_sign_in', reason: 'scopes_changed' });
    });
    it('pinned scopes and a token with no scope record (signed in before the pin): needs a sign-in', () => {
      write({ access_token: 'a', token_type: 'Bearer', refresh_token: 'r' });
      expect(readSignIn(url, {}, null, dir).state).toBe('signed_in');
      expect(readSignIn(url, {}, { oauth: true }, dir).state).toBe('signed_in');
      expect(readSignIn(url, {}, { scopes: 'read:a' }, dir)).toMatchObject({ state: 'needs_sign_in', reason: 'scopes_changed' });
    });
    it('like mcp-remote: a token needs token_type, and a numeric text expires_at counts as a number', () => {
      const now = 1_000_000_000_000;
      write({ access_token: 'a', expires_at: now + 3_600_000 });
      expect(readSignIn(url, {}, null, dir, now).state).toBe('needs_sign_in');
      write({ access_token: 'a', token_type: 'Bearer', expires_at: String(now - 1) });
      expect(readSignIn(url, {}, null, dir, now)).toMatchObject({ state: 'needs_sign_in', reason: 'expired' });
    });
    it('an expires_at that is not a number makes the file unusable; 0 means no expiry (as mcp-remote)', () => {
      write({ access_token: 'a', token_type: 'Bearer', expires_at: 'soon' });
      expect(readSignIn(url, {}, null, dir).state).toBe('needs_sign_in');
      write({ access_token: 'a', token_type: 'Bearer', expires_at: 0 });
      expect(readSignIn(url, {}, null, dir).state).toBe('signed_in');
    });
    it('an unreadable file counts as no sign-in', () => {
      fs.writeFileSync(file(), '{not json');
      expect(readSignIn(url, {}, null, dir).state).toBe('needs_sign_in');
    });
  });
});

describe('hidden tools', () => {
  it('matches like mcp-remote --ignore-tool: * is any text, case does not matter, the whole name', () => {
    expect(toolHidden(['delete*'], 'deleteIssue')).toBe(true);
    expect(toolHidden(['delete*'], 'DeleteIssue')).toBe(true);
    expect(toolHidden(['delete*'], 'undelete')).toBe(false);
    expect(toolHidden(['*Write'], 'executeWrite')).toBe(true);
    expect(toolHidden(['a.b'], 'aXb')).toBe(false);
    expect(toolHidden([], 'x')).toBe(false);
  });
  it('filters a tools list', () => {
    expect(filterHiddenTools([{ name: 'read' }, { name: 'write' }, { nope: 1 }], ['write'])).toEqual([{ name: 'read' }, { nope: 1 }]);
  });
});
