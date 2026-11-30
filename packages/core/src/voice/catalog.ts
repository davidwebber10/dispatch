/**
 * Voice tools (4.17.0): the catalog of the owner's MCP tools, for the voice's `find_tool`.
 *
 * About 370 tools on about 20 servers (the owner's own MCP servers, the plugins and the Dispatch
 * integrations). Their schemas are far too large for the voice session (about 670 KB), so the voice
 * gets none of them up front: `find_tool` searches this catalog by words, and gives the voice the few
 * tools that fit, each with a short description, its inputs and whether the voice may call it.
 *
 * Where it comes from (research 2026-11-30, Claude Code 2.1.332):
 *  - The hints: the CLI's `mcp_status` control request lists every server and its tools with the
 *    hints that are true (`readOnly`, `destructive`). It has no description.
 *  - The descriptions and the inputs: the tool list that the CLI sends with a model request. The
 *    catalog process (voice/runner.ts `captureCatalog`) points the CLI at a stub on the loopback
 *    address that keeps that list and answers 400. No model runs and no login is sent.
 * The two lists are joined by name.
 */
import { voiceMayCall } from './tool-policy.js';

export interface CatalogTool {
  /** The full name: `mcp__<server>__<tool>`. */
  name: string;
  server: string;
  description: string;
  schema: Record<string, unknown>;
  hints: { readOnly?: boolean; destructive?: boolean };
  /** voiceMayCall: the voice may call it with no spoken yes. */
  read: boolean;
}

/** The server part of a tool name, as the CLI writes it: other characters become `_`. */
export const serverKey = (server: string): string => server.replace(/[^a-zA-Z0-9_-]/g, '_');

interface StatusServer { name?: unknown; status?: unknown; tools?: unknown }
interface CapturedTool { name?: unknown; description?: unknown; input_schema?: unknown }

/** Join the captured tool list (descriptions, schemas) with the `mcp_status` hints. MCP tools only. */
export function joinCatalog(captured: readonly CapturedTool[], status: readonly StatusServer[]): CatalogTool[] {
  const hints = new Map<string, CatalogTool['hints']>();
  for (const s of status) {
    if (typeof s?.name !== 'string' || !Array.isArray(s.tools)) continue;
    for (const t of s.tools as { name?: unknown; annotations?: Record<string, unknown> }[]) {
      if (typeof t?.name !== 'string') continue;
      const a = t.annotations ?? {};
      hints.set(`mcp__${serverKey(s.name)}__${t.name}`, { ...(a.readOnly === true ? { readOnly: true } : {}), ...(a.destructive === true ? { destructive: true } : {}) });
    }
  }
  const out: CatalogTool[] = [];
  for (const c of captured) {
    if (typeof c?.name !== 'string' || !c.name.startsWith('mcp__')) continue;
    const server = c.name.split('__')[1] ?? '';
    const h = hints.get(c.name) ?? {};
    out.push({
      name: c.name, server, hints: h,
      description: typeof c.description === 'string' ? c.description : '',
      schema: c.input_schema && typeof c.input_schema === 'object' ? c.input_schema as Record<string, unknown> : { type: 'object', properties: {} },
      read: voiceMayCall({ name: c.name, hints: h }),
    });
  }
  return out;
}

const words = (s: string): string[] => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
const STOP = new Set(['the', 'and', 'for', 'of', 'to', 'in', 'on', 'my', 'me', 'a', 'an', 'is', 'what', 'with', 'from', 'by', 'or', 'all', 'any', 'tool']);
/** A plain stem: "meetings" and "meeting" match, "emails" and "email" match. */
const stem = (w: string): string => (w.length > 4 && w.endsWith('ies') ? `${w.slice(0, -3)}y` : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);

/**
 * The tools that fit some words, best first. A word in the tool's own name counts most, then the
 * server, then the description. Read tools win a tie: the voice can use them at once.
 */
export function searchCatalog(tools: readonly CatalogTool[], query: string, limit = 6): CatalogTool[] {
  const q = [...new Set(words(query).filter((w) => !STOP.has(w)).map(stem))];
  if (!q.length) return [];
  const scored: { t: CatalogTool; n: number }[] = [];
  for (const t of tools) {
    const name = new Set(words(t.name.split('__').slice(2).join(' ')).map(stem));
    const server = new Set(words(t.server).map(stem));
    const desc = new Set(words(t.description.slice(0, 600)).map(stem));
    let n = 0;
    let hit = 0;
    for (const w of q) {
      const s = (name.has(w) ? 3 : 0) + (server.has(w) ? 2 : 0) + (desc.has(w) ? 1 : 0);
      if (s) hit++;
      n += s;
    }
    if (!n) continue;
    n += hit * 2 + (t.read ? 0.5 : 0); // more of the words beats one strong word
    scored.push({ t, n });
  }
  return scored.sort((a, b) => b.n - a.n || a.t.name.localeCompare(b.t.name)).slice(0, limit).map((s) => s.t);
}

const MAX_DESC = 240;
const MAX_PROPS = 10;

/** What `find_tool` gives the voice for one tool: short, with the inputs it can fill. */
export function toolForVoice(t: CatalogTool): Record<string, unknown> {
  const props = (t.schema.properties && typeof t.schema.properties === 'object' ? t.schema.properties : {}) as Record<string, Record<string, unknown>>;
  const required = Array.isArray(t.schema.required) ? (t.schema.required as unknown[]).filter((x): x is string => typeof x === 'string') : [];
  const inputs: Record<string, string> = {};
  // The required inputs first, then the others, up to a limit.
  const keys = [...required, ...Object.keys(props).filter((k) => !required.includes(k))].slice(0, MAX_PROPS);
  for (const k of keys) {
    const p = props[k] ?? {};
    const type = typeof p.type === 'string' ? p.type : Array.isArray(p.enum) ? 'one of' : 'any';
    const en = Array.isArray(p.enum) ? ` (${(p.enum as unknown[]).slice(0, 6).join(', ')})` : '';
    const d = typeof p.description === 'string' ? `: ${p.description.replace(/\s+/g, ' ').slice(0, 100)}` : '';
    inputs[k] = `${type}${required.includes(k) ? ', required' : ''}${en}${d}`;
  }
  return {
    name: t.name,
    what: t.description.replace(/\s+/g, ' ').trim().slice(0, MAX_DESC),
    inputs,
    you_may_call_it: t.read ? 'yes: it only reads' : 'no: it changes something, so it needs Chat and the owner\'s yes (start_work)',
  };
}
