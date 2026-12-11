/**
 * Every row's status for its card, remote or local (docs/integrations.md "Check"). A remote row's
 * status comes from its shared copy (shared-proxy.ts); a local command row has no copy in the daemon
 * (each thread starts its own), so its status is the result of its last check: start it once, ask
 * for its tools, stop it (probe.ts checkStdio).
 */
import type { Integration } from '../db/integrations.js';
import type { IntegrationStatus, SharedIntegrations } from './shared-proxy.js';
import { buildLaunch, unsafeValues, type LaunchSpec } from './launcher.js';
import { findSecretRefs } from './secret-refs.js';
import { checkStdio } from './probe.js';
import { inheritedEnv } from '../platform/inherited-env.js';

export interface IntegrationHealthDeps {
  /** The shared copies of remote rows; null when threads run their own (no status for remote rows then). */
  shared: SharedIntegrations | null;
  /** Each `${NAME}` the row references, resolved (Doppler first, then the daemon env). */
  resolve: (names: string[]) => Promise<Record<string, string>>;
  env?: NodeJS.ProcessEnv;
  /** Tests: the most a local command may take to list its tools (ms). */
  stdioTimeoutMs?: number;
  check?: typeof checkStdio;
}

interface LocalResult { status: IntegrationStatus; print: string }

const printOf = (i: Integration) => JSON.stringify([i.command, i.args, i.env]);

export class IntegrationHealth {
  private local = new Map<string, LocalResult>();
  private running = new Map<string, Promise<IntegrationStatus | null>>();

  constructor(private deps: IntegrationHealthDeps) {}

  /** The card's facts, or null when there is nothing to say (a local row never checked, or no shared copy). */
  status(i: Integration): IntegrationStatus | null {
    if (i.type === 'remote') return this.deps.shared?.status(i) ?? null;
    if (this.running.has(i.id)) return { state: 'starting' };
    const r = this.local.get(i.id);
    return r && r.print === printOf(i) ? r.status : null; // a changed command is not the one checked
  }

  /** Check the row now (see SharedIntegrations.check for a remote row). */
  check(i: Integration, opts: { retry?: boolean; waitMs?: number } = {}): Promise<IntegrationStatus | null> {
    if (i.type === 'remote') return this.deps.shared?.check(i, opts) ?? Promise.resolve(null);
    if (!i.enabled || !i.command) return Promise.resolve(this.status(i));
    const inFlight = this.running.get(i.id);
    if (inFlight) return inFlight;
    const p = this.checkLocal(i).finally(() => { if (this.running.get(i.id) === p) this.running.delete(i.id); });
    this.running.set(i.id, p);
    return p;
  }

  /** Check every row that is on, all at once; resolves when all are done. */
  async checkAll(rows: Integration[], opts: { retry?: boolean } = {}): Promise<void> {
    await Promise.all(rows.filter((r) => r.enabled).map((r) => this.check(r, opts).catch(() => null)));
  }

  /** Forget a removed row. */
  forget(id: string): void { this.local.delete(id); }

  private async checkLocal(i: Integration): Promise<IntegrationStatus> {
    const at = new Date().toISOString();
    const done = (status: IntegrationStatus): IntegrationStatus => { this.local.set(i.id, { status, print: printOf(i) }); return status; };
    const fail = (message: string) => done({ state: 'error', message, since: at, lastStart: { at, ok: false } });
    const tpl: LaunchSpec = { name: i.name, type: 'stdio', command: i.command, args: i.args, env: i.env };
    const names = findSecretRefs(i);
    let values: Record<string, string> = {};
    try { values = names.length ? await this.deps.resolve(names) : {}; } catch { values = {}; }
    const missing = names.filter((n) => !Object.hasOwn(values, n));
    if (missing.length) return fail(`Cannot resolve ${missing.map((n) => '${' + n + '}').join(', ')}: not set in Doppler or the daemon environment.`);
    const unsafe = unsafeValues(tpl, values);
    if (unsafe.length) return fail(`Refusing to start: ${unsafe.join('; ')}.`);
    const plan = buildLaunch(tpl, values);
    // As a thread starts it: the daemon's environment without its own credentials, then the row's values.
    const env = { ...inheritedEnv(this.deps.env ?? process.env), ...plan.env } as Record<string, string>;
    const r = await (this.deps.check ?? checkStdio)({ command: plan.command, args: plan.args, env }, { timeoutMs: this.deps.stdioTimeoutMs ?? 60_000 });
    if (!r.ok) return fail(`${r.message} Each thread starts this command the same way, so its tools would be missing there too.`);
    return done({ state: 'connected', tools: r.tools, since: at, lastStart: { at, ok: true } });
  }
}
