/**
 * Claude Code's adapter for integrations/live-servers.ts: a running Pretty (stream-json) thread takes
 * a new MCP server through the control request `mcp_set_servers`. Verified live on Claude Code
 * 2.1.345 (2026-12-11): the answer is `{added, removed, errors}`, the server shows in `mcp_status`
 * with `scope: "dynamic"` and its tools load in the running session.
 *
 * `mcp_set_servers` REPLACES the thread's dynamic set, so the adapter keeps, per thread, every server
 * it added and sends them all each time. A server the thread already has (from its spawn config, or
 * one added before) is left alone.
 *
 * The thread key: Claude Code does not expand `${VAR}` in the env of a server sent this way (checked
 * live), but the server process inherits the CLI's own environment, which holds DISPATCH_AUTH. So the
 * entry is the stdio one WITHOUT a DISPATCH_AUTH value, and no key is written or sent anywhere new.
 */
import type { McpServerSpec } from '../mcp/injection.js';
import type { LiveServerAdapter, LiveThread } from '../integrations/live-servers.js';

type Control = (terminalId: string, request: Record<string, unknown>, what: string, timeoutMs?: number) => Promise<any>;

interface StdioEntry { type: 'stdio'; command: string; args: string[]; env?: Record<string, string> }

/** The stdio entry of a spec for `mcp_set_servers`: the key is inherited, never a value here. */
export function dynamicEntry(spec: McpServerSpec): StdioEntry {
  const env = { ...(spec.env ?? {}) };
  delete env.DISPATCH_AUTH;
  delete env.DISPATCH_AUTH_FILE;
  return { type: 'stdio', command: spec.command, args: spec.args, ...(Object.keys(env).length ? { env } : {}) };
}

export function claudeLiveServers(deps: {
  /** The Claude Code manager's control request (manager.ts controlRequest); undefined when there is none. */
  control: Control | undefined;
  /** The manager has a live session for this thread. */
  isAlive: (terminalId: string) => boolean;
}): LiveServerAdapter & { forget(terminalId: string): void } {
  const added = new Map<string, Record<string, StdioEntry>>();
  return {
    support: { addServers: !!deps.control },
    owns: (t: LiveThread) => t.type === 'claude-code' && t.structured && deps.isAlive(t.id),
    async addServers(terminalId, specs) {
      if (!deps.control) throw new Error('no control channel');
      const status = await deps.control(terminalId, { subtype: 'mcp_status' }, 'tool status', 10_000);
      const have = new Set<string>(Array.isArray(status?.mcpServers) ? status.mcpServers.map((s: any) => String(s?.name ?? '')) : []);
      const mine = { ...(added.get(terminalId) ?? {}) };
      const fresh = specs.filter((s) => !have.has(s.name) && !mine[s.name]);
      if (!fresh.length) return;
      for (const s of fresh) mine[s.name] = dynamicEntry(s);
      const r = await deps.control(terminalId, { subtype: 'mcp_set_servers', servers: mine }, 'tool update', 20_000);
      const errors = r?.errors && typeof r.errors === 'object' ? Object.keys(r.errors) : [];
      if (errors.some((n) => fresh.some((s) => s.name === n))) throw new Error(`Claude Code refused ${errors.join(', ')}`);
      added.set(terminalId, mine);
    },
    forget: (terminalId) => { added.delete(terminalId); },
  };
}
