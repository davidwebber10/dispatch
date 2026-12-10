// Share tabs: the daemon's sources for the viewer page's tabs (docs/superpowers/specs/2026-12-01-share-plugin-tabs-design.md
// and its Fable review, which overrides the earlier sections).
//
//  - A plugin tab is `<plugin id>:<tab id>`, declared in the plugin's manifest (`share.tabs`). Its content is a list
//    of cards (protocol.ts `Card`): data the viewer page draws with its own renderers; no plugin code runs there.
//  - The Inbox tab (`previews:inbox`) is built HERE, from the stored Inbox documents, at send time: an item belongs
//    to a thread by the writer the daemon stamped from the thread's key (never the body's `terminalId`); an item of
//    `kind: "secret"` never becomes a card; with the share's history off only items made after the share began show.
//  - Any other plugin tab shows the cards the owner, or the thread itself (its own key, with the plugin's grant
//    `threads:publish-share`), published for that thread (table share_tab_cards). Never a plugin key, never a role run.
//  - Files (`files`) is built in: the thread's folder, read only. Only git-tracked files; no hidden path segment, no
//    secrets-file name on any segment, no credential (files/secret-paths.ts); one folder level at a time with an entry
//    limit; a file's text through readProjectCodeFile (one open descriptor, no hard link, no binary, 256 KB). The switch
//    is refused when the folder is the home folder, holds it, or is not a git work tree.
//
// Every card and every Files answer leaves through the share's ViewerFrames and secret mask (service.ts goLive).
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import * as pluginData from '../db/plugin-data.js';
import { ProjectFileError, readProjectCodeFile } from '../plugins/files.js';
import { isSecretPath, type SecretRoots } from '../files/secret-paths.js';
import type { PathPolicy } from '../files/path-policy.js';
import type { PluginShareTab } from '../plugins/manifest.js';
import { snapshotPath } from '../plugins/snapshots.js';
import { deniedName } from './gate-rules.js';
// Git only through the daemon's guarded helpers: `core.fsmonitor` off (a repository's own config never runs a
// command here), no shell, no optional lock, the GIT_* location variables dropped (tests/privsep/spawn-sites).
import { git as gitSync } from '../docs/git.js';
import { gitOrNull } from '../git/exec.js';
import { FILES_TAB, TAB_LIMITS, cleanCards, type Card, type CardImage, type FilesEntry, type TabIcon, type TabInfo } from './protocol.js';

export const INBOX_PLUGIN_ID = 'previews';
export const INBOX_TAB = `${INBOX_PLUGIN_ID}:inbox`;
/** The grant a plugin gives threads to publish cards to their own share tab. */
export const PUBLISH_GRANT = 'threads:publish-share';
const DROP_PREFIX = 'preview:';
/** The largest Inbox image shown inline on the viewer page (raw bytes; base64 stays under the card image cap). */
export const INBOX_IMAGE_MAX_BYTES = Math.floor(TAB_LIMITS.cardImageMaxChars / 4) * 3;
/** Images an Inbox item shows inline; the rest are named. */
const INBOX_IMAGES_PER_ITEM = 4;

export const FILES_INFO: TabInfo = { id: FILES_TAB, label: 'Files', icon: 'folder', hint: 'The thread’s folder, read only: git-tracked files, never a secrets file.' };

/** A tab the Share dialog can offer for one thread. `unavailable`: why its switch cannot be turned on. */
export interface AvailableTab extends TabInfo { count?: number; unavailable?: string }

/** A Files answer before the relay's rid and path are added. */
export type FilesBody =
  | { ok: true; entries: FilesEntry[]; more?: boolean }
  | { ok: true; file: { name: string; text: string; size: number } }
  | { ok: false; error: string };

/** What ShareService asks of the tabs (a test passes a fake). */
export interface ShareTabSource {
  /** The tabs this thread can show, with Files' reason when it cannot. `since`: count only items after it (ms), null = all. */
  available(thread: { id: string; cwd?: string | null }, since: number | null): AvailableTab[];
  /** The cards of a plugin tab for this thread. `since`: history off, only items made at or after it (ms). */
  cards(tabId: string, terminalId: string, since: number | null): Card[];
  /** One Files request, checked here. */
  files(thread: { id: string; cwd?: string | null }, op: 'list' | 'read', rel: string): Promise<FilesBody>;
  /** The texts of live `kind: secret` Inbox items: joined to the share's known secrets (masked everywhere). */
  secretTexts?(): string[];
  /** Store the cards a caller published for a thread's plugin tab ('ok'), or say why not. */
  publish?(pluginId: string, tab: string, terminalId: string, cards: unknown, byThread: boolean): PublishResult;
}

export type PublishResult = 'ok' | 'built-in' | 'unknown' | 'no-grant';

// ── Inbox ─────────────────────────────────────────────────────────────────────

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

interface InboxFile { fileId: string; name: string; mime: string }
const filesOf = (v: Record<string, unknown>): InboxFile[] => (Array.isArray(v.files) ? v.files : [])
  .filter((f): f is Record<string, unknown> => !!f && typeof f === 'object')
  .map((f) => ({ fileId: str(f.fileId), name: str(f.name) || 'file', mime: str(f.mime) }));

/** A small CSV reader: quoted cells, doubled quotes, commas and line ends inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = []; let cell = ''; let q = false;
  for (let i = 0; i < text.length && rows.length < TAB_LIMITS.tableRowsMax; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if ((cell || row.length) && rows.length < TAB_LIMITS.tableRowsMax) { row.push(cell); rows.push(row); }
  return rows.map((r) => r.slice(0, TAB_LIMITS.tableColsMax).map((c) => c.slice(0, TAB_LIMITS.tableCellMaxChars)));
}

function namesCard(head: Omit<Card, 'kind' | 'body'>, files: InboxFile[], id = head.id): Card {
  const names = files.map((f) => f.name).join(', ');
  const body = `${files.length === 1 ? 'A file' : `${files.length} files`} on the owner's Mac (they open there, not here): ${names}`;
  return { ...head, id, kind: 'text', body: body.slice(0, TAB_LIMITS.cardTextMaxChars) } as Card;
}

/** The cards of one Inbox item (most items are one card; images are one card each). */
function itemCards(v: Record<string, unknown>, key: string, at: string, image?: (fileId: string) => CardImage | null): Card[] {
  const note = str(v.note).slice(0, TAB_LIMITS.cardNoteMaxChars);
  const head = { id: (str(v.id) || key.slice(DROP_PREFIX.length)).slice(0, 80), title: (str(v.title) || 'Item').slice(0, TAB_LIMITS.cardTitleMaxChars), at, ...(note ? { note } : {}) };
  const text = str(v.text).slice(0, TAB_LIMITS.cardTextMaxChars);
  const files = filesOf(v);
  const fileCards = (): Card[] => {
    const out: Card[] = [];
    const rest: InboxFile[] = [];
    for (const f of files) {
      const img = out.length < INBOX_IMAGES_PER_ITEM && IMAGE_TYPES.has(f.mime) && image ? image(f.fileId) : null;
      if (img) out.push({ ...head, id: `${head.id}:${out.length}`, kind: 'image', body: img });
      else rest.push(f);
    }
    if (rest.length) out.push(namesCard(head, rest, out.length ? `${head.id}:files` : head.id));
    return out;
  };
  switch (v.kind) {
    case 'command': {
      const list = Array.isArray(v.commands) ? v.commands.filter((c): c is string => typeof c === 'string') : text.split(/\r?\n/).filter((c) => c.trim());
      return [{ ...head, kind: 'command', body: list.slice(0, TAB_LIMITS.cardListMax) }];
    }
    case 'link': return [{ ...head, kind: 'link', body: str(v.url) || text.trim() }];
    case 'code': return [{ ...head, kind: 'code', body: text, ...(str(v.language) ? { lang: str(v.language) } : {}) }];
    case 'steps': {
      const steps = (Array.isArray(v.steps) ? v.steps : []).filter((s): s is Record<string, unknown> => !!s && typeof s === 'object')
        .map((s) => ({ text: str(s.text).slice(0, TAB_LIMITS.cardItemMaxChars), ...(str(s.command) ? { command: str(s.command).slice(0, TAB_LIMITS.cardItemMaxChars) } : {}) }));
      return [{ ...head, kind: 'steps', body: steps.slice(0, TAB_LIMITS.cardListMax) }];
    }
    case 'table': return text ? [{ ...head, kind: 'table', body: parseCsv(text) }] : fileCards();
    case 'doc': return [{ ...head, kind: 'markdown', body: text }];
    case 'diff': return [{ ...head, kind: 'diff', body: text }];
    case 'card': {
      const fields = (Array.isArray(v.fields) ? v.fields : []).filter((f): f is Record<string, unknown> => !!f && typeof f === 'object')
        .map((f) => `- **${str(f.label)}:** ${str(f.value)}`);
      const url = str(v.url);
      return [{ ...head, kind: 'markdown', body: [text, fields.join('\n'), url].filter(Boolean).join('\n\n').slice(0, TAB_LIMITS.cardTextMaxChars) }];
    }
    case 'images': case 'files': return fileCards();
    case 'text': return [{ ...head, kind: 'text', body: text }];
    default: {
      // No kind (the older tool): its text, then its files.
      const out: Card[] = text ? [{ ...head, kind: 'text', body: text }] : [];
      if (files.length) out.push(...fileCards().map((c, i) => (out.length && i === 0 && c.id === head.id ? { ...c, id: `${head.id}:files` } : c)));
      return out;
    }
  }
}

const timeOf = (v: Record<string, unknown>, d: pluginData.PluginDoc): number => {
  const t = Date.parse(str(v.createdAt) || d.updatedAt);
  return Number.isFinite(t) ? t : 0;
};

/** The Inbox items this thread made (by the stamped writer), with no secret, oldest first. */
function inboxItems(docs: readonly pluginData.PluginDoc[], terminalId: string, since: number | null): { doc: pluginData.PluginDoc; v: Record<string, unknown>; t: number }[] {
  const out: { doc: pluginData.PluginDoc; v: Record<string, unknown>; t: number }[] = [];
  for (const d of docs) {
    if (!d.key.startsWith(DROP_PREFIX) || d.writer?.terminalId !== terminalId) continue;
    const v = d.value;
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const o = v as Record<string, unknown>;
    if (o.kind === 'secret') continue; // never, whatever else the document says
    const t = timeOf(o, d);
    if (since !== null && t < since) continue;
    out.push({ doc: d, v: o, t });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** The Inbox tab of one thread, as cards. */
export function inboxCards(docs: readonly pluginData.PluginDoc[], terminalId: string, since: number | null, image?: (fileId: string) => CardImage | null): Card[] {
  const cards: Card[] = [];
  for (const { doc, v, t } of inboxItems(docs, terminalId, since)) cards.push(...itemCards(v, doc.key, new Date(t).toISOString(), image));
  return cleanCards(cards);
}

/** The texts of the live `kind: secret` Inbox items (an expired one has no text). */
export function inboxSecretTexts(docs: readonly pluginData.PluginDoc[]): string[] {
  const out: string[] = [];
  for (const d of docs) {
    const v = d.value as Record<string, unknown> | null;
    if (d.key.startsWith(DROP_PREFIX) && v && typeof v === 'object' && v.kind === 'secret' && typeof v.text === 'string' && v.text) out.push(v.text);
  }
  return out;
}

/** An Inbox image (its snapshot), inline, when it is small enough; null otherwise. */
export function inboxImageReader(db: Database.Database, dataDir: string): (fileId: string) => CardImage | null {
  return (fileId) => {
    try {
      const f = pluginData.getFile(db, INBOX_PLUGIN_ID, fileId);
      if (!f || !IMAGE_TYPES.has(f.mime) || f.size > INBOX_IMAGE_MAX_BYTES) return null;
      const p = snapshotPath(dataDir, INBOX_PLUGIN_ID, pluginData.getFileSnapshot(db, INBOX_PLUGIN_ID, fileId));
      if (!p) return null;
      const st = fs.lstatSync(p);
      if (!st.isFile() || st.size > INBOX_IMAGE_MAX_BYTES) return null;
      return { mediaType: f.mime as CardImage['mediaType'], data: fs.readFileSync(p).toString('base64') };
    } catch { return null; }
  };
}

// ── cards a plugin published ──────────────────────────────────────────────────

export function publishedCards(db: Database.Database, pluginId: string, tab: string, terminalId: string): Card[] {
  const r = db.prepare('SELECT cards FROM share_tab_cards WHERE plugin_id = ? AND tab = ? AND terminal_id = ?').get(pluginId, tab, terminalId) as { cards: string } | undefined;
  if (!r) return [];
  try { return cleanCards(JSON.parse(r.cards)); } catch { return []; }
}

/** Replace a thread's cards of one plugin tab (an empty list clears them). Returns what was kept. */
export function setPublishedCards(db: Database.Database, pluginId: string, tab: string, terminalId: string, cards: unknown): Card[] {
  const clean = cleanCards(cards);
  if (!clean.length) {
    db.prepare('DELETE FROM share_tab_cards WHERE plugin_id = ? AND tab = ? AND terminal_id = ?').run(pluginId, tab, terminalId);
    return [];
  }
  db.prepare(`INSERT INTO share_tab_cards (plugin_id, tab, terminal_id, cards, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(plugin_id, tab, terminal_id) DO UPDATE SET cards = excluded.cards, updated_at = excluded.updated_at`)
    .run(pluginId, tab, terminalId, JSON.stringify(clean), Date.now());
  return clean;
}

// ── Files ─────────────────────────────────────────────────────────────────────

const realOr = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

function isGitWorkTree(dir: string): boolean {
  return gitSync(dir, ['rev-parse', '--is-inside-work-tree'])?.trim() === 'true';
}

/** Why the Files switch cannot be on for this folder, or null when it can. */
export function filesProblem(cwd: string | null | undefined, home: string): string | null {
  if (!cwd) return 'This thread has no folder.';
  let real: string;
  try { real = fs.realpathSync(cwd); } catch { return 'The thread’s folder does not exist.'; }
  const h = realOr(home);
  const below = real.endsWith(path.sep) ? real : real + path.sep;
  if (real === h || h.startsWith(below)) return 'The thread’s folder is your home folder or holds it, so Files stays off.';
  if (!isGitWorkTree(real)) return 'The thread’s folder is not a git work tree, so Files stays off.';
  return null;
}

/** A path from a viewer: relative, `/`-separated, no empty, `.` or `..` part. '' is the folder itself (list only). */
function cleanRel(p: unknown): string | null {
  if (typeof p !== 'string' || p.length > TAB_LIMITS.filesPathMaxChars || p.includes('\0')) return null;
  if (p === '') return '';
  if (p.startsWith('/') || path.isAbsolute(p)) return null;
  const parts = p.split('/');
  if (parts.some((s) => !s || s === '.' || s === '..')) return null;
  return p;
}

/** A part a viewer never sees: hidden, or a secrets-file name. */
const blockedPart = (s: string): boolean => s.startsWith('.') || deniedName(s);

const TRACKED_TTL_MS = 5000;
const TRACKED_MAX = 200_000;
const REFUSED = 'This file is not one Files shows.';

export interface ShareFilesOptions { policy: PathPolicy; secretRoots: SecretRoots; now?: () => number }

/** The Files tab: git-tracked files of a folder, one level at a time, and one file's text. */
export class ShareFiles {
  private cache = new Map<string, { at: number; files: string[] }>();
  constructor(private readonly o: ShareFilesOptions) {}
  private now(): number { return this.o.now?.() ?? Date.now(); }

  /** The tracked files under the folder (paths relative to it) that a viewer may see. Cached for a few seconds. */
  private async tracked(real: string): Promise<string[] | null> {
    const hit = this.cache.get(real);
    if (hit && this.now() - hit.at < TRACKED_TTL_MS) return hit.files;
    const out = await gitOrNull(real, ['ls-files', '-z', '--cached'], { timeoutMs: 5000, maxBuffer: 64 * 1024 * 1024 });
    if (out === null) return null;
    const files: string[] = [];
    for (const f of out.split('\0')) {
      if (!f || files.length >= TRACKED_MAX) continue;
      if (f.split('/').some(blockedPart)) continue;
      if (isSecretPath(path.join(real, f), this.o.secretRoots)) continue;
      files.push(f);
    }
    if (this.cache.size > 50) this.cache.clear();
    this.cache.set(real, { at: this.now(), files });
    return files;
  }

  async list(cwd: string, p: string): Promise<FilesBody> {
    const rel = cleanRel(p);
    if (rel === null || (rel && rel.split('/').some(blockedPart))) return { ok: false, error: 'No such folder.' };
    const real = realOr(cwd);
    const files = await this.tracked(real);
    if (!files) return { ok: false, error: 'The folder cannot be listed.' };
    const prefix = rel ? `${rel}/` : '';
    const kids = new Map<string, boolean>();
    for (const f of files) {
      if (!f.startsWith(prefix)) continue;
      const rest = f.slice(prefix.length);
      const i = rest.indexOf('/');
      const name = i < 0 ? rest : rest.slice(0, i);
      if (name) kids.set(name, (kids.get(name) ?? false) || i >= 0);
    }
    if (rel && !kids.size) return { ok: false, error: 'No such folder.' };
    const sorted = [...kids.entries()].sort(([a, ad], [b, bd]) => (ad !== bd ? (ad ? -1 : 1) : a < b ? -1 : a > b ? 1 : 0));
    const entries: FilesEntry[] = sorted.slice(0, TAB_LIMITS.filesEntriesMax).map(([name, dir]) => {
      if (dir) return { name, dir };
      try { const st = fs.lstatSync(path.join(real, prefix + name)); return st.isFile() ? { name, dir, size: st.size } : { name, dir }; } catch { return { name, dir }; }
    });
    return { ok: true, entries, ...(sorted.length > entries.length ? { more: true } : {}) };
  }

  async read(cwd: string, p: string): Promise<FilesBody> {
    const rel = cleanRel(p);
    if (!rel) return { ok: false, error: REFUSED };
    const real = realOr(cwd);
    const files = await this.tracked(real);
    if (!files || !files.includes(rel)) return { ok: false, error: REFUSED };
    // Every check again on the real path: a tracked link to a hidden or secrets file is refused too.
    let realFile: string;
    try { realFile = fs.realpathSync(path.join(real, rel)); } catch { return { ok: false, error: 'No such file.' }; }
    const relReal = path.relative(real, realFile);
    if (!relReal || relReal.startsWith('..') || path.isAbsolute(relReal) || relReal.split(path.sep).some(blockedPart)) return { ok: false, error: REFUSED };
    try {
      const r = await readProjectCodeFile(real, rel, { policy: this.o.policy, secretRoots: this.o.secretRoots, maxBytes: TAB_LIMITS.filesTextMaxBytes });
      return { ok: true, file: { name: r.name, text: r.text, size: Buffer.byteLength(r.text, 'utf8') } };
    } catch (e) {
      const status = e instanceof ProjectFileError ? e.status : 0;
      const error = status === 404 ? 'No such file.' : status === 413 ? 'The file is larger than 256 KB.' : status === 415 ? 'Not a text file.' : REFUSED;
      return { ok: false, error };
    }
  }
}

// ── the source ────────────────────────────────────────────────────────────────

/** A plugin row as the source reads it (registry.ts PluginRow). */
interface PluginLike { id: string; enabled: boolean; error?: string; share?: { tabs: PluginShareTab[] }; permissions?: string[] }

export interface ShareTabsSourceOptions {
  db: Database.Database;
  plugins: { list(): PluginLike[] };
  files: ShareFiles;
  /** The owner's home folder: Files is refused on it and above it. */
  home: string;
  /** An Inbox image, inline (inboxImageReader). */
  image?: (fileId: string) => CardImage | null;
}

export class ShareTabsSource implements ShareTabSource {
  constructor(private readonly o: ShareTabsSourceOptions) {}

  /** The plugin tabs that exist now: enabled, loadable plugins with a `share` block. */
  pluginTabs(): { pluginId: string; tab: PluginShareTab; id: string; grants: boolean }[] {
    const out: { pluginId: string; tab: PluginShareTab; id: string; grants: boolean }[] = [];
    let rows: PluginLike[] = [];
    try { rows = this.o.plugins.list(); } catch { /* none */ }
    for (const p of rows) {
      if (!p.enabled || p.error || !p.share) continue;
      for (const tab of p.share.tabs) out.push({ pluginId: p.id, tab, id: `${p.id}:${tab.id}`, grants: (p.permissions ?? []).includes(PUBLISH_GRANT) });
    }
    return out;
  }

  private docs(): pluginData.PluginDoc[] {
    try { return pluginData.listDocs(this.o.db, INBOX_PLUGIN_ID, { values: true }); } catch { return []; }
  }

  available(thread: { id: string; cwd?: string | null }, since: number | null): AvailableTab[] {
    const out: AvailableTab[] = [];
    for (const t of this.pluginTabs()) {
      const info: AvailableTab = { id: t.id, label: t.tab.label, icon: t.tab.icon as TabIcon, ...(t.tab.hint ? { hint: t.tab.hint } : {}) };
      if (t.id === INBOX_TAB) info.count = inboxItems(this.docs(), thread.id, since).length;
      out.push(info);
    }
    const problem = filesProblem(thread.cwd, this.o.home);
    out.push({ ...FILES_INFO, ...(problem ? { unavailable: problem } : {}) });
    return out;
  }

  cards(tabId: string, terminalId: string, since: number | null): Card[] {
    const t = this.pluginTabs().find((x) => x.id === tabId);
    if (!t) return [];
    if (tabId === INBOX_TAB) return inboxCards(this.docs(), terminalId, since, this.o.image);
    const cards = publishedCards(this.o.db, t.pluginId, t.tab.id, terminalId);
    return since === null ? cards : cards.filter((c) => { const at = Date.parse(c.at); return !Number.isFinite(at) || at >= since; });
  }

  async files(thread: { id: string; cwd?: string | null }, op: 'list' | 'read', rel: string): Promise<FilesBody> {
    const problem = filesProblem(thread.cwd, this.o.home);
    if (problem) return { ok: false, error: problem };
    return op === 'list' ? this.o.files.list(thread.cwd!, rel) : this.o.files.read(thread.cwd!, rel);
  }

  secretTexts(): string[] { return inboxSecretTexts(this.docs()); }

  /**
   * Who may publish to a plugin tab: 'ok', 'built-in' (the Inbox: the daemon builds it), 'unknown' (no such tab of an
   * enabled plugin), or 'no-grant' (a thread key, and the plugin does not grant threads:publish-share).
   */
  publishable(pluginId: string, tab: string, byThread: boolean): PublishResult {
    const t = this.pluginTabs().find((x) => x.pluginId === pluginId && x.tab.id === tab);
    if (!t) return 'unknown';
    if (t.id === INBOX_TAB) return 'built-in';
    if (byThread && !t.grants) return 'no-grant';
    return 'ok';
  }

  publish(pluginId: string, tab: string, terminalId: string, cards: unknown, byThread: boolean): PublishResult {
    const why = this.publishable(pluginId, tab, byThread);
    if (why === 'ok') setPublishedCards(this.o.db, pluginId, tab, terminalId, cards);
    return why;
  }
}
