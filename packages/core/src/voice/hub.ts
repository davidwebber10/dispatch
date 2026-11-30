/**
 * Voice tools (4.17.0): the daemon side of the voice's own tools, for one session. The session
 * (session.ts) asks; the hub runs: the MCP tools through the warm runner (runner.ts), the catalog
 * search (catalog.ts), the local files (local-files.ts), and the sends to the owner's Inbox.
 *
 * The read-only rule is checked HERE, before any MCP call, by the full tool name and its hints
 * (tool-policy.ts). The runner runs whatever it is asked, so nothing reaches it unchecked.
 *
 * A send is an ordinary Inbox item (the bundled Inbox plugin's storage, `preview:<id>`) with
 * `source: 'voice'`, so it stays after the call; and a `voice:send` event, so the Talk view shows it
 * at once. There is no second inbox.
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import * as pluginData from '../db/plugin-data.js';
import * as sessionsDb from '../db/sessions.js';
import { searchCatalog, toolForVoice, type CatalogTool } from './catalog.js';
import { voiceMayCall } from './tool-policy.js';
import { listFiles, readFile, type LocalFilesOptions } from './local-files.js';
import type { VoiceToolRunner } from './runner.js';
import type { VoiceSend } from './tools.js';

export const INBOX_PLUGIN = 'previews';

export interface HubResult { ok: boolean; text: string; refused?: string }

export interface VoiceToolHub {
  /** Run one MCP tool by its full name. A tool that is not a read is refused here. */
  mcp(name: string, args: Record<string, unknown>): Promise<HubResult>;
  /** The best tools for some words. Null: the catalog is not built yet. */
  find(query: string): Record<string, unknown>[] | null;
  listFiles(path: string): Record<string, unknown>;
  readFile(path: string): Promise<Record<string, unknown>>;
  /** Put an item in the owner's Inbox (the Talk view shows a pop-up). */
  send(item: VoiceSend): { ok: true; id: string } | { ok: false; error: string };
  stop(): void;
}

export interface HubOptions {
  db: Database.Database;
  runner: VoiceToolRunner;
  catalog: () => CatalogTool[] | null;
  files: LocalFilesOptions;
  /** The Talk session's id and project: the send event names them. */
  sessionId: string;
  project: string | null;
  broadcast: (e: { type: string; [k: string]: unknown }) => void;
  now?: () => number;
}

const ATLASSIAN = /^mcp__Atlassian__/;
/** The first site id in the answer of getAccessibleAtlassianResources. */
export function firstCloudId(text: string): string | null {
  try {
    const v = JSON.parse(text);
    const list = Array.isArray(v) ? v : Array.isArray(v?.resources) ? v.resources : Array.isArray(v?.sites) ? v.sites : [];
    const id = list.find((r: any) => typeof r?.id === 'string')?.id;
    if (id) return id;
  } catch { /* not JSON: look for a UUID */ }
  return /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.exec(text)?.[0] ?? null;
}

export function createVoiceHub(o: HubOptions): VoiceToolHub {
  let cloudId: Promise<string | null> | null = null;
  const hintsOf = (name: string): CatalogTool['hints'] | undefined => {
    const c = o.catalog()?.find((t) => t.name === name);
    if (c) return c.hints;
    // No catalog yet: the runner's newest status has the hints.
    const [, server, ...rest] = name.split('__');
    const tool = rest.join('__');
    for (const s of o.runner.servers as any[]) {
      if (String(s?.name ?? '').replace(/[^a-zA-Z0-9_-]/g, '_') !== server || !Array.isArray(s.tools)) continue;
      const t = s.tools.find((x: any) => x?.name === tool);
      if (t) return { ...(t.annotations?.readOnly ? { readOnly: true } : {}), ...(t.annotations?.destructive ? { destructive: true } : {}) };
    }
    return undefined;
  };
  const atlassianSite = (): Promise<string | null> => {
    cloudId ??= o.runner.call('mcp__Atlassian__getAccessibleAtlassianResources', {}).then((r) => (r.ok ? firstCloudId(r.text) : null));
    return cloudId;
  };

  return {
    async mcp(name, args) {
      if (!voiceMayCall({ name, hints: hintsOf(name) })) {
        return { ok: false, text: '', refused: 'This tool changes something, or it is not known to only read. It needs Chat and the owner\'s yes.' };
      }
      const input = { ...args };
      if (ATLASSIAN.test(name) && !input.cloudId) {
        const site = await atlassianSite();
        if (site) input.cloudId = site;
      }
      return o.runner.call(name, input);
    },
    find(query) {
      const cat = o.catalog();
      if (!cat) return null;
      return searchCatalog(cat, query, 6).map(toolForVoice);
    },
    listFiles: (p) => listFiles(o.files, p),
    readFile: (p) => readFile(o.files, p),
    send(item) {
      const id = randomUUID();
      const createdAt = new Date((o.now ?? Date.now)()).toISOString();
      const project = o.project ? sessionsDb.getById(o.db, o.project) : null;
      // The Inbox's own kinds: a link, a picture by its address, a document, a card.
      const look = item.kind === 'url' ? { kind: 'link', url: item.url, text: item.url, note: item.body ?? null }
        : item.kind === 'image' ? { kind: 'images', url: item.url, text: null, note: item.body ?? null }
          : item.kind === 'markdown' ? { kind: 'doc', text: item.body, note: null }
            : { kind: 'card', text: item.body ?? null, url: item.url, fields: item.fields ?? [], note: null };
      const doc = {
        id, source: 'voice', voiceSessionId: o.sessionId,
        sessionId: o.project, sessionName: project?.name ?? null, terminalId: null, terminalLabel: null,
        title: item.title, files: [], createdAt, seenAt: null, ...look,
      };
      try {
        pluginData.setDoc(o.db, INBOX_PLUGIN, `preview:${id}`, doc, null);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      try { o.broadcast({ type: 'plugin:data', id: INBOX_PLUGIN, key: `preview:${id}` }); } catch { /* the Inbox reloads on open */ }
      try { o.broadcast({ type: 'voice:send', sessionId: o.sessionId, item: { id, ...item, at: Date.parse(createdAt) } }); } catch { /* the Inbox has it */ }
      return { ok: true, id };
    },
    stop: () => o.runner.stop(),
  };
}
