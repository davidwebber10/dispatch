import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import { IntegrationsService, maskIntegration } from '../../src/integrations/service.js';
import { decodeLaunchSpec } from '../../src/integrations/launcher.js';
import { serverUrlHash } from '../../src/integrations/remote-auth.js';
import { findSecretRefs } from '../../src/integrations/secret-refs.js';
import type { McpServerSpec } from '../../src/mcp/injection.js';

const URL1 = 'https://mcp.example.com/mcp';

describe('IntegrationsService: remote sign-in settings', () => {
  let configDir: string;
  let s: IntegrationsService;
  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'svc-auth-'));
    const d = new Database(':memory:'); initSchema(d);
    s = new IntegrationsService(d, null, () => true, { mcpRemoteConfigDir: () => configDir });
  });
  afterEach(() => { fs.rmSync(configDir, { recursive: true, force: true }); });
  // As mcp-remote 0.14.3 writes it: the scope request is always recorded (here the one the rows below pin).
  const signIn = (requested_scope?: string) => fs.writeFileSync(path.join(configDir, `${serverUrlHash(URL1, {})}_tokens.json`), JSON.stringify({ access_token: 'a', token_type: 'Bearer', refresh_token: 'r', ...(requested_scope ? { requested_scope } : {}) }));

  it('stores the settings on a remote row, normalized; a stdio row cannot have them', () => {
    const i = s.add({ type: 'remote', name: 'docs', url: URL1, auth: { oauth: true, scopes: ' read:a ', hiddenTools: ['delete*', ''] } });
    expect(i.auth).toEqual({ oauth: true, scopes: 'read:a', hiddenTools: ['delete*'] });
    expect(s.list()[0].auth).toEqual(i.auth);
    expect(() => s.add({ type: 'stdio', name: 'x', command: 'y', auth: { oauth: true } } as any)).toThrow(/remote/);
    expect(s.add({ type: 'remote', name: 'plain', url: URL1 }).auth).toBeNull();
  });

  it('refuses a typed-in client secret, whether Doppler is connected or not', () => {
    expect(() => s.add({ type: 'remote', name: 'g', url: URL1, auth: { clientId: 'id', clientSecret: 'shh-literal' } })).toThrow(/\$\{NAME\}/);
    const d = new Database(':memory:'); initSchema(d);
    const noDoppler = new IntegrationsService(d, null, () => false);
    expect(() => noDoppler.add({ type: 'remote', name: 'g', url: URL1, auth: { clientId: 'id', clientSecret: 'shh-literal' } })).toThrow(/\$\{NAME\}/);
  });

  it('updates the settings of a remote row; null clears them', () => {
    const i = s.add({ type: 'remote', name: 'docs', url: URL1 });
    expect(s.updateAuth(i.id, { oauth: true, callbackPort: 41000 })?.auth).toEqual({ oauth: true, callbackPort: 41000 });
    expect(s.updateAuth(i.id, null)?.auth).toBeNull();
    expect(() => s.updateAuth(i.id, { callbackPort: 1 })).toThrow(/port/);
    const st = s.add({ type: 'stdio', name: 'local', command: 'x' });
    expect(() => s.updateAuth(st.id, { oauth: true })).toThrow(/remote/);
    expect(s.updateAuth('missing', { oauth: true })).toBeNull();
  });

  it('the client secret reference counts as a secret reference of the row', () => {
    const i = s.add({ type: 'remote', name: 'g', url: URL1, auth: { clientId: 'id', clientSecret: '${G_SECRET}' } });
    expect(findSecretRefs(i)).toEqual(['G_SECRET']);
  });

  it('a thread key sees the settings but no client secret value (there is none: only the reference)', () => {
    const i = s.add({ type: 'remote', name: 'g', url: URL1, auth: { oauth: true, clientId: 'id', clientSecret: '${G_SECRET}' } });
    expect(maskIntegration(i).auth).toEqual({ oauth: true, clientId: 'id', clientSecret: '${G_SECRET}' });
  });

  it('per-thread spec: the sign-in flags go to mcp-remote', () => {
    signIn('read:a');
    s.add({ type: 'remote', name: 'docs', url: URL1, auth: { oauth: true, scopes: 'read:a', hiddenTools: ['write*'] } });
    expect(s.getServerSpecs()).toEqual([{ name: 'docs', command: 'npx', args: ['-y', 'mcp-remote@0.14.3', URL1, '--static-oauth-client-metadata', '{"scope":"read:a"}', '--ignore-tool', 'write*'] }]);
  });

  it('per-thread spec: an OAuth row with no sign-in is left out, so no thread opens a browser tab', () => {
    s.add({ type: 'remote', name: 'docs', url: URL1, auth: { oauth: true } });
    s.add({ type: 'remote', name: 'open', url: 'https://other.example.com/mcp' });
    expect(s.getServerSpecs().map((x) => x.name)).toEqual(['open']);
    signIn();
    expect(s.getServerSpecs().map((x) => x.name)).toEqual(['docs', 'open']);
  });

  it('the launcher spec carries the settings, the client secret as a template only', () => {
    const d = new Database(':memory:'); initSchema(d);
    const l = new IntegrationsService(d, { nodePath: '/n', launcherPath: '/l.js', secretsDir: '/s' }, () => true, { mcpRemoteConfigDir: () => configDir });
    l.add({ type: 'remote', name: 'g', url: URL1, auth: { clientId: 'id', clientSecret: '${G_SECRET}' } });
    const [spec] = l.getServerSpecs();
    expect(spec.command).toBe('/n');
    expect(decodeLaunchSpec(spec.args[4])).toEqual({ name: 'g', type: 'remote', url: URL1, headers: {}, env: {}, auth: { clientId: 'id', clientSecret: '${G_SECRET}' } });
  });

  describe('with the shared proxy', () => {
    const shared = (i: { name: string }): McpServerSpec => ({ name: i.name, command: 'node', args: ['/bridge.js'], authEnv: true, http: { url: `http://127.0.0.1:1/api/integrations/mcp/${i.name}` } });
    beforeEach(() => { s.setShared({ specFor: shared }); });

    it('a remote row reaches threads through the daemon; the per-thread spec is kept for a thread without a key', () => {
      s.add({ type: 'remote', name: 'open', url: 'https://other.example.com/mcp' });
      s.add({ type: 'stdio', name: 'fs', command: 'x' });
      const [open, fs1] = s.getServerSpecs();
      expect(open).toMatchObject({ name: 'open', http: { url: 'http://127.0.0.1:1/api/integrations/mcp/open' }, authEnv: true, integration: 'open' });
      expect(open.sharedFallback).toEqual({ name: 'open', command: 'npx', args: ['-y', 'mcp-remote@0.14.3', 'https://other.example.com/mcp'] });
      expect(fs1).toEqual({ name: 'fs', command: 'x', args: [] });
    });

    it('an OAuth row with no sign-in still gets its shared entry (it tells the agent to ask for a sign-in), and no per-thread fallback', () => {
      s.add({ type: 'remote', name: 'docs', url: URL1, auth: { oauth: true } });
      const [docs] = s.getServerSpecs();
      expect(docs.http).toBeDefined();
      expect(docs.sharedFallback).toBeNull();
    });
  });

  it('the sign-in check reads the folder the row\'s own environment names', () => {
    const own = path.join(configDir, 'own');
    fs.mkdirSync(path.join(own, 'mcp-remote-v1'), { recursive: true });
    const i = s.add({ type: 'remote', name: 'docs', url: URL1, env: { MCP_REMOTE_CONFIG_DIR: own }, auth: { oauth: true } });
    expect(s.signInOf(i).state).toBe('needs_sign_in');
    fs.writeFileSync(path.join(own, 'mcp-remote-v1', `${serverUrlHash(URL1, {})}_tokens.json`), JSON.stringify({ access_token: 'a', token_type: 'Bearer' }));
    expect(s.signInOf(i).state).toBe('signed_in');
  });

  it('a per-thread OAuth copy runs through the launcher with the no-browser folder', () => {
    signIn();
    const d = new Database(':memory:'); initSchema(d);
    const l = new IntegrationsService(d, { nodePath: '/n', launcherPath: '/l.js', secretsDir: '/s' }, () => true, { mcpRemoteConfigDir: () => configDir, noBrowserDir: () => '/nb' });
    l.add({ type: 'remote', name: 'docs', url: URL1, auth: { oauth: true } });
    const [spec] = l.getServerSpecs();
    expect(spec.command).toBe('/n');
    expect(decodeLaunchSpec(spec.args[4])).toMatchObject({ auth: { oauth: true }, noBrowserDir: '/nb' });
  });

  it('a remote row cannot name its sign-in folder with a secret reference', () => {
    expect(() => s.add({ type: 'remote', name: 'r', url: URL1, env: { HOME: '${SOME_HOME}' } })).toThrow(/HOME/);
    expect(() => s.add({ type: 'remote', name: 'r', url: URL1, env: { MCP_REMOTE_CONFIG_DIR: '${D}' } })).toThrow(/MCP_REMOTE_CONFIG_DIR/);
  });

  it('export and import carry the settings', () => {
    s.add({ type: 'remote', name: 'docs', url: URL1, auth: { oauth: true, hiddenTools: ['x'] } });
    const doc = s.export();
    expect(doc.integrations[0].auth).toEqual({ oauth: true, hiddenTools: ['x'] });
    const d = new Database(':memory:'); initSchema(d);
    const s2 = new IntegrationsService(d);
    expect(s2.import(doc).added).toEqual(['docs']);
    expect(s2.list()[0].auth).toEqual({ oauth: true, hiddenTools: ['x'] });
  });
});
