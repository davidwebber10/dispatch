// Smart approvals on Claude Code (--permission-mode auto). On a hosted box every tool of each
// company-system server gets a `permissions.allow` rule (the platform decides for those tools); no other
// server does. Native mode (not hosted): only the box's own card-only and state-only tools, as before.
// Other threads are unchanged.
import { it, expect, beforeEach, afterEach, describe } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import { SessionService } from '../../src/sessions/service.js';
import { PTYManager } from '../../src/pty/manager.js';
import { StructuredSessionManager } from '../../src/structured/manager.js';
import { setProfileSource, fallbackProfile, type Profile } from '../../src/os/profile.js';
import { osServerSpecs, resetCurrentOsServerNames, resetReservedNonOsServerNames } from '../../src/os/os-servers.js';
import { businessDropIn } from '../../src/os/hosted-mcp-policy.js';
import { enforceHostedMcp, finalizeOsServers } from '../../src/sessions/spawn-injection.js';
import type { McpServerSpec } from '../../src/mcp/injection.js';
import { dispatchToolAllowRules } from '../../src/providers/claude-permissions.js';

class NoPty extends PTYManager {
  override spawn(): number { return 1; }
  override isAlive(): boolean { return false; }
  override kill(): void {}
  override killAll(): void {}
}
class CapturingClaude extends StructuredSessionManager {
  calls: { args: string[] }[] = [];
  override isAlive(): boolean { return false; }
  override spawn(_id: string, opts: { command: string; args: string[] }): number { this.calls.push({ args: opts.args }); return 9; }
  override kill(): void {}
}

let sandbox: string; let svc: SessionService; let claude: CapturingClaude;
function setup(profile: Profile): void {
  setProfileSource(() => profile);
  svc.setIntegrationsSpecs(() => [
    { name: 'own-notes', command: 'node', args: ['/x.js'] },
    ...osServerSpecs({ daemonApi: 'http://127.0.0.1:1', systems: ['os', 'crm', 'mail_box'], bridgePath: '/bridge.js' }),
  ]);
}
const allPermissionsOf = (args: string[]): Record<string, string[]> | undefined => JSON.parse(args[args.indexOf('--settings') + 1]).permissions;
/** Dispatch's own read and report tools: every auto mode thread allows them (providers/claude-permissions.ts). */
const DISPATCH = dispatchToolAllowRules({});
/** The rules besides those. */
const permissionsOf = (args: string[]): Record<string, string[]> | undefined => {
  const p = allPermissionsOf(args);
  return p && { ...p, allow: p.allow.filter((r) => !DISPATCH.includes(r)) };
};

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-allow-'));
  fs.mkdirSync(path.join(sandbox, 'proj'));
  const db = new Database(':memory:'); initSchema(db);
  sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 't', workingDir: path.join(sandbox, 'proj') });
  svc = new SessionService(db, new NoPty(), path.join(sandbox, 'mcp.json'));
  claude = new CapturingClaude();
  svc.registerStructuredManager('claude-code', claude);
  resetCurrentOsServerNames();
  resetReservedNonOsServerNames();
});
afterEach(() => { setProfileSource(() => fallbackProfile(process.env)); resetCurrentOsServerNames(); resetReservedNonOsServerNames(); fs.rmSync(sandbox, { recursive: true, force: true }); });

it('native mode: a smart business chat thread allows every connect tool and the connections list/refresh, and no data tool', () => {
  setup('business');
  svc.createTerminal('s1', 'claude-code', 'A', false, undefined, undefined, { transport: 'structured' });
  const args = claude.calls[0].args;
  expect(args.join(' ')).toContain('--permission-mode auto');
  const perms = permissionsOf(args)!;
  expect(perms.allow).toEqual(expect.arrayContaining(['mcp__crm__connect', 'mcp__mail-box__connect', 'mcp__connections__list', 'mcp__connections__refresh']));
  expect(perms.allow).toHaveLength(4);
  for (const rule of perms.allow) expect(rule).toMatch(/__(connect|list|refresh)$/);
  expect(perms.allow.some((r) => r.startsWith('mcp__crm__') && !r.endsWith('__connect'))).toBe(false);
  expect(perms.allow.some((r) => r.includes('own-notes'))).toBe(false);
  expect(perms.ask).toBeUndefined(); // no ask rules today; unchanged
});

it('native mode (not a hosted box): exactly the rules of before, nothing for a whole server', () => {
  expect(process.env.OS_BASE_URL).toBeUndefined();
  setup('business');
  svc.createTerminal('s1', 'claude-code', 'A', false, undefined, undefined, { transport: 'structured' });
  expect(permissionsOf(claude.calls[0].args)!.allow.sort()).toEqual(['mcp__connections__list', 'mcp__connections__refresh', 'mcp__crm__connect', 'mcp__mail-box__connect']);
});

it('a hosted box, developer profile, smart thread: --settings allows every tool of each company-system server and nothing else', () => {
  const saved = { base: process.env.OS_BASE_URL, token: process.env.OS_BOX_TOKEN };
  process.env.OS_BASE_URL = 'https://os.example';
  process.env.OS_BOX_TOKEN = 'test-box-token';
  try {
    setup('developer');
    svc.createTerminal('s1', 'claude-code', 'A', false, undefined, undefined, { transport: 'structured', approvals: 'smart' });
    const args = claude.calls[0].args;
    expect(args[0]).toBe('--strict-mcp-config');
    expect(permissionsOf(args)!.allow).toEqual(['mcp__connections__*', 'mcp__crm__*', 'mcp__mail-box__*']);
    expect(permissionsOf(args)!.allow.some((r) => r.includes('own-notes'))).toBe(false);
  } finally {
    if (saved.base === undefined) delete process.env.OS_BASE_URL; else process.env.OS_BASE_URL = saved.base;
    if (saved.token === undefined) delete process.env.OS_BOX_TOKEN; else process.env.OS_BOX_TOKEN = saved.token;
  }
});

it('an explicit smart thread of a developer gets the same allow rules', () => {
  setup('developer');
  svc.createTerminal('s1', 'claude-code', 'A', false, undefined, undefined, { transport: 'structured', approvals: 'smart' });
  expect(permissionsOf(claude.calls[0].args)?.allow).toContain('mcp__crm__connect');
});

it('a developer thread with no approvals setting: auto mode, and only the read and report tools of Dispatch are allowed for it', () => {
  setup('developer');
  svc.createTerminal('s1', 'claude-code', 'A', false, undefined, undefined, { transport: 'structured' });
  const args = claude.calls[0].args;
  expect(args.join(' ')).toContain('--permission-mode auto');
  const allow = allPermissionsOf(args)!.allow;
  expect(allow).toEqual(expect.arrayContaining(['mcp__dispatch__list_threads', 'mcp__dispatch__report_status']));
  expect(allow.some((r) => /spawn|message_thread|archive|complete/.test(r))).toBe(false); // those go to the classifier
});

it('a thread set to auto or ask approvals is unchanged: no permission rules (business threads are always smart)', () => {
  setup('developer');
  svc.createTerminal('s1', 'claude-code', 'A', false, undefined, undefined, { transport: 'structured', approvals: 'auto' });
  svc.createTerminal('s1', 'claude-code', 'B', false, undefined, undefined, { transport: 'structured', approvals: 'ask' });
  for (const c of claude.calls) {
    expect(c.args.join(' ')).toContain('--permission-mode default');
    expect(permissionsOf(c.args)).toBeUndefined();
  }
});

// The business box: Claude Code ignores `--settings` rules there (allowManagedPermissionRulesOnly), so the
// rules must reach the managed drop-in. These run the spawn's own order: finalizeOsServers (collision
// names), then enforceHostedMcp (the drop-in document), with the file write captured.
function businessDoc(systems: string[], own: McpServerSpec[] = []): { specs: McpServerSpec[]; doc: Record<string, any> } {
  const specs: McpServerSpec[] = [...own, ...osServerSpecs({ daemonApi: 'http://127.0.0.1:1', systems, bridgePath: '/bridge.js' })];
  finalizeOsServers(specs, [], own.map((s) => s.name));
  let doc: Record<string, any> | null = null;
  enforceHostedMcp(specs, 'business', (d) => { doc = d; return null; });
  return { specs, doc: doc! };
}

describe('the business drop-in through the spawn path', () => {
  it('a smart business spawn allows every tool of each company-system server, and nothing else', () => {
    const { doc } = businessDoc(['os', 'crm']);
    expect(doc.permissions).toEqual({ allow: ['mcp__connections__*', 'mcp__crm__*'] });
    expect(doc.allowManagedMcpServersOnly).toBe(true);
  });

  it('a collision-renamed server gets the renamed rule; the other server with the name gets none', () => {
    const { doc } = businessDoc(['os', 'crm'], [{ name: 'crm', command: 'node', args: ['/own.js'] }]);
    expect(doc.permissions.allow).toContain('mcp__os-crm__*');
    expect(doc.permissions.allow).not.toContain('mcp__crm__*');
  });

  it('a non-OS server with a similar name is never allowed: another letter case, a longer name, a `__` name', () => {
    const own: McpServerSpec[] = [
      { name: 'CRM', command: 'node', args: ['/a.js'], bundled: true },
      { name: 'crm-tools', command: 'node', args: ['/b.js'], bundled: true },
      { name: 'crm__x', command: 'node', args: ['/c.js'], bundled: true },
    ];
    const { specs, doc } = businessDoc(['os', 'crm'], own);
    // `CRM` differs only in case: the company system becomes `os-crm`.
    expect(specs.filter((s) => s.osSystem).map((s) => s.name)).toEqual(['connections', 'os-crm']);
    expect(doc.permissions.allow).toEqual(['mcp__connections__*', 'mcp__os-crm__*']);
    for (const rule of doc.permissions.allow) expect(own.some((o) => rule === `mcp__${o.name}__*`)).toBe(false);
  });

  it('a name a non-OS server had in an earlier spawn stays reserved: a company system never takes it', () => {
    businessDoc(['crm'], [{ name: 'dispatch', command: 'node', args: ['/agency.js'], bundled: true }]);
    const later = businessDoc(['os', 'dispatch']);
    expect(later.specs.filter((s) => s.osSystem).map((s) => s.name)).toEqual(['connections', 'os-dispatch']);
    expect(later.doc.permissions.allow).toEqual(['mcp__connections__*', 'mcp__os-dispatch__*']);
  });

  it('a system whose id is `connections`: each server keeps its own whole-server rule', () => {
    const a = businessDoc(['os', 'connections']);
    expect(a.specs.filter((s) => s.osSystem).map((s) => [s.name, s.osSystem])).toEqual([['connections', 'os'], ['os-connections', 'connections']]);
    expect(a.doc.permissions.allow).toEqual(['mcp__connections__*', 'mcp__os-connections__*']);
  });

  it('an ask rule reaches the drop-in (the only place it works on a business box)', () => {
    const specs = osServerSpecs({ daemonApi: 'http://127.0.0.1:1', systems: ['crm'], bridgePath: '/bridge.js' });
    expect(businessDropIn(specs, ['mcp__crm__send']).permissions).toEqual({ allow: ['mcp__crm__*'], ask: ['mcp__crm__send'] });
  });

  it('the drop-in only adds rule lists to `permissions`; the image file keeps disableBypassPermissionsMode', () => {
    const { doc } = businessDoc(['os', 'crm']);
    expect(Object.keys(doc.permissions).every((k) => k === 'allow' || k === 'ask')).toBe(true);
    const image = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../../docker/hosted/policy/claude-managed-settings.json'), 'utf8'));
    expect(image.permissions.disableBypassPermissionsMode).toBe('disable');
    expect(image.allowManagedPermissionRulesOnly).toBe(true);
  });
});
