/**
 * A new integration and the threads that already run (docs/integrations.md "Running threads").
 *
 * A thread's set of MCP servers is fixed when its process starts: every harness reads its servers
 * from the config Dispatch writes at spawn. An integration added (or turned on) later is not in that
 * set, which is why a thread "had to be restarted" to see it. This module is the one place that
 * decides, per running thread, what happens instead:
 *
 *   - a harness whose adapter says `addServers` (Claude Code in Pretty: the stream-json control
 *     request `mcp_set_servers`) gets the new server now, while it runs;
 *   - every other running thread is reported as "gets it after a restart", so the page can say so at
 *     the moment of the add and offer the restart, instead of the person finding out by failing.
 *
 * A row that was already in a thread's set but had no sign-in is a different case: its server is
 * there, with no tools, and the shared copy sends `notifications/tools/list_changed` when the sign-in
 * lands (routes/integrations.ts). That needs no restart where the harness reloads its tool list.
 */
import type { McpServerSpec } from '../mcp/injection.js';

/** What a harness can do for a thread that runs when an integration is added. */
export interface LiveServerSupport {
  /** A running thread can take a new MCP server without a restart. */
  addServers: boolean;
}

/** A running agent thread. `busy`: a turn runs now (a restart would cut it). */
export interface LiveThread { id: string; label: string; type: string; structured: boolean; busy: boolean }

export interface LiveServerAdapter {
  support: LiveServerSupport;
  /** This adapter serves the thread (its harness and transport). */
  owns(t: LiveThread): boolean;
  /** Add these servers to the running thread. Throws when the harness refused one. */
  addServers(terminalId: string, specs: McpServerSpec[]): Promise<void>;
}

export interface LiveReport {
  /** Threads that got the new tools now. */
  updated: Pick<LiveThread, 'id' | 'label' | 'type'>[];
  /** Threads that get them at their next start. */
  needRestart: Pick<LiveThread, 'id' | 'label' | 'type' | 'busy'>[];
}

export interface LiveIntegrationsDeps {
  /** Every agent thread whose process runs now. */
  liveThreads: () => LiveThread[];
  adapters: LiveServerAdapter[];
  /** The thread server entries of these integrations, as a new thread would get them. */
  specsFor: (names: string[]) => McpServerSpec[];
}

const brief = (t: LiveThread) => ({ id: t.id, label: t.label, type: t.type });

export class LiveIntegrations {
  constructor(private deps: LiveIntegrationsDeps) {}

  /**
   * Integrations `names` were just added or turned on: give them to every running thread that can
   * take them, and report the rest. Never throws; a thread whose harness refused goes to needRestart.
   */
  async added(names: string[]): Promise<LiveReport> {
    const report: LiveReport = { updated: [], needRestart: [] };
    let threads: LiveThread[] = [];
    try { threads = this.deps.liveThreads(); } catch { threads = []; }
    if (!threads.length || !names.length) return report;
    let specs: McpServerSpec[] = [];
    try { specs = this.deps.specsFor(names); } catch { specs = []; }
    await Promise.all(threads.map(async (t) => {
      const a = this.deps.adapters.find((x) => x.owns(t));
      if (a?.support.addServers && specs.length) {
        try { await a.addServers(t.id, specs); report.updated.push(brief(t)); return; } catch { /* below */ }
      }
      report.needRestart.push({ ...brief(t), busy: t.busy });
    }));
    return report;
  }
}
