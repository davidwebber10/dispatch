// packages/core/src/os/os-skills.ts
// Connection skills from the platform (contract 1, the platform's "connection skills" document).
//
// The platform keeps a skills library. It sends a hosted box the COMPLETE set of skills its owner should
// have now (GET {OS_BASE_URL}/api/dispatch/skills?contract=1, with the box's own headers). The box writes
// each one as a Claude Code skill folder and removes the folders it wrote earlier that left the set:
//
//   <skills dir>/<folder>/SKILL.md         frontmatter (name, description) + the body
//   <skills dir>/<folder>/.os-skill.json   the marker: {"managed_by", "id", "etag", "contract": 1}
//
// In the user's own folder (one-user box) only a folder with the marker is ever replaced or removed; a
// person's own skill is never touched, and one that holds the name of a platform skill blocks that skill
// (a warning in the box log). The managed folder (privilege separation) is root's and only this sync
// writes it, so anything in it without the marker is removed.
//
// The answers:
//   200  the whole set: write what changed, remove marked folders that are not in it.
//   304  no change (If-None-Match): check the folders against the last set (repairs a changed folder).
//   404  with exactly {"contract":1,"skills_off":true}: the platform gives this owner no skills: remove
//        every marked folder. A bare 404 (no such body) keeps everything: a missing route or a
//        rollback must not wipe the skills.
//   401  do nothing. 5xx, a timeout, a redirect (never followed: it would carry the box headers),
//        another status, or a body that breaks the contract: keep everything and try again later.
//        Nothing is ever deleted on these.
//
// When: at daemon start, before each thread spawn (coalesced, at most once per 5 s), every 15 minutes,
// and after a failure (backoff 30 s → 15 min). Hosted boxes only (OS_BASE_URL + the outbound token);
// a local install never constructs a working instance.
//
// WHERE (osSkillsTarget):
//   privilege separation   Claude Code's MANAGED skills folder. /etc/claude-code/.claude/skills is a link
//                          (docker/hosted/Dockerfile) to /run/dispatch/claude-skills, root-owned 0755. The
//                          daemon (root) writes it; the agent user can read it and cannot change it, so
//                          an agent cannot forge or edit a platform skill. One folder for every account.
//   one user               the primary Claude config dir's `skills/` (CLAUDE_CONFIG_DIR, else
//                          ~/.claude). Every added account links its `skills/` to it
//                          (auth/claude-config-dirs.ts), so one folder serves every account. The agent is
//                          the same user and CAN change these folders; each refresh puts a changed or
//                          forged marked folder right again (see docs/hosted.md, "Connection skills").
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { boxLog } from './box-log.js';
import { privsep, type PrivsepConfig } from '../privsep/config.js';
import { primaryClaudeConfigDir } from '../auth/claude-config-dirs.js';

export const OS_SKILLS_CONTRACT = 1;
/** The marker's `managed_by` value (the platform's contract fixes it). */
export const OS_SKILL_MANAGED_BY = 'os';
export const OS_SKILL_MARKER = '.os-skill.json';
export const OS_SKILL_FILE = 'SKILL.md';

export const MAX_SKILLS = 200;
export const MAX_BODY_BYTES = 48 * 1024;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_DESCRIPTION_CHARS = 1024;
export const MAX_FOLDER_CHARS = 64;

const FOLDER_RE = /^os-[a-z0-9]+(-[a-z0-9]+)*$/;
const ID_RE = /^[a-z][a-z0-9_]{1,79}$/;
/** An etag goes into a request header: a plain token only. */
const ETAG_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** Claude Code's managed skills folder on Linux, and where the image links it. */
export const CLAUDE_MANAGED_SKILLS_LINK = '/etc/claude-code/.claude/skills';
export const DEFAULT_MANAGED_SKILLS_DIR = '/run/dispatch/claude-skills';

export interface OsSkill {
  id: string;
  folder: string;
  description: string;
  body: string;
  etag: string;
}

export interface OsSkillsTarget {
  dir: string;
  /** `managed`: root-owned, the agent can only read it. `user`: the agent's own config dir. */
  kind: 'managed' | 'user';
}

/** Where this box writes the platform's skills (see the head of this file). */
export function osSkillsTarget(env: NodeJS.ProcessEnv = process.env, cfg: PrivsepConfig | null = privsep()): OsSkillsTarget {
  if (cfg) return { dir: env.DISPATCH_CLAUDE_SKILLS_DIR?.trim() || DEFAULT_MANAGED_SKILLS_DIR, kind: 'managed' };
  return { dir: path.join(primaryClaudeConfigDir(env), 'skills'), kind: 'user' };
}

/** A folder name the box may write: `os-` + lower-case words joined by single hyphens, at most 64 characters. */
export function validFolder(v: unknown): v is string {
  return typeof v === 'string' && v.length <= MAX_FOLDER_CHARS && FOLDER_RE.test(v);
}

// ── The contract ─────────────────────────────────────────────────────────────

export type ParsedSkills =
  | { kind: 'ok'; etag: string; skills: OsSkill[]; rejected: Array<{ id: string | null; reason: string }> }
  | { kind: 'contract'; contract: unknown }
  | { kind: 'bad'; reason: string };

/**
 * Read a 200 body. `bad` and `contract` mean: keep what the box has. A single entry that breaks a rule is
 * rejected (left out of the set), never cut or repaired, except that line breaks in a description become
 * spaces (the contract promises one line).
 */
export function parseSkillsResponse(text: string): ParsedSkills {
  if (Buffer.byteLength(text, 'utf-8') > MAX_RESPONSE_BYTES) return { kind: 'bad', reason: 'too_large' };
  let body: unknown;
  try { body = JSON.parse(text); } catch { return { kind: 'bad', reason: 'not_json' }; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { kind: 'bad', reason: 'not_object' };
  const o = body as Record<string, unknown>;
  if (o.contract !== OS_SKILLS_CONTRACT) return { kind: 'contract', contract: o.contract };
  if (typeof o.etag !== 'string' || !ETAG_RE.test(o.etag)) return { kind: 'bad', reason: 'etag' };
  if (!Array.isArray(o.skills)) return { kind: 'bad', reason: 'skills' };
  if (o.skills.length > MAX_SKILLS) return { kind: 'bad', reason: 'too_many' };
  const skills: OsSkill[] = [];
  const rejected: Array<{ id: string | null; reason: string }> = [];
  const folders = new Set<string>();
  const ids = new Set<string>();
  for (const raw of o.skills) {
    const r = parseSkill(raw);
    if ('reason' in r) { rejected.push(r); continue; }
    if (folders.has(r.folder) || ids.has(r.id)) { rejected.push({ id: r.id, reason: 'duplicate' }); continue; }
    folders.add(r.folder);
    ids.add(r.id);
    skills.push(r);
  }
  return { kind: 'ok', etag: o.etag, skills, rejected };
}

function parseSkill(raw: unknown): OsSkill | { id: string | null; reason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { id: null, reason: 'not_object' };
  const s = raw as Record<string, unknown>;
  const id = typeof s.id === 'string' && ID_RE.test(s.id) ? s.id : null;
  if (!id) return { id: null, reason: 'id' };
  if (!validFolder(s.folder)) return { id, reason: 'folder' };
  if (s.name !== s.folder) return { id, reason: 'name' };
  if (typeof s.description !== 'string') return { id, reason: 'description' };
  const description = s.description.replace(/[\r\n\u2028\u2029\u0085]+/g, ' ').trim();
  if (!description || description.length > MAX_DESCRIPTION_CHARS) return { id, reason: 'description' };
  if (typeof s.body_markdown !== 'string') return { id, reason: 'body' };
  if (Buffer.byteLength(s.body_markdown, 'utf-8') > MAX_BODY_BYTES) return { id, reason: 'too_large' };
  if (typeof s.etag !== 'string' || !ETAG_RE.test(s.etag)) return { id, reason: 'etag' };
  return { id, folder: s.folder, description, body: s.body_markdown, etag: s.etag };
}

/** A YAML double-quoted scalar: `\` and `"` escaped, every control or line-break character as an escape. */
export function yamlDoubleQuoted(text: string): string {
  let out = '"';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const c = text.charCodeAt(i);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c === 0) out += '\\0';
    else if (c < 0x20 || c === 0x7f) out += `\\x${c.toString(16).padStart(2, '0')}`;
    else if (c === 0x85) out += '\\N';
    else if (c === 0x2028) out += '\\L';
    else if (c === 0x2029) out += '\\P';
    else if (c === 0xfeff) out += '\\uFEFF';
    else if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { out += ch + text[i + 1]; i++; } else out += `\\u${c.toString(16).toUpperCase()}`;
    } else if (c >= 0xdc00 && c <= 0xdfff) out += `\\u${c.toString(16).toUpperCase()}`;
    else out += ch;
  }
  return `${out}"`;
}

/** The SKILL.md the box writes for one skill. */
export function renderSkillMd(s: OsSkill): string {
  const body = s.body.endsWith('\n') ? s.body : `${s.body}\n`;
  return `---\nname: ${s.folder}\ndescription: ${yamlDoubleQuoted(s.description)}\n---\n\n${body}`;
}

/** The marker file the box writes for one skill. */
export function renderMarker(s: OsSkill): string {
  return `${JSON.stringify({ managed_by: OS_SKILL_MANAGED_BY, id: s.id, etag: s.etag, contract: OS_SKILLS_CONTRACT })}\n`;
}

// ── The folders ──────────────────────────────────────────────────────────────

export interface ReconcileResult {
  written: string[];
  removed: string[];
  /** Managed (root-owned) folder only: entries nobody but the sync should have made, removed. */
  strays: string[];
  /** Managed target whose folder failed `managedDirProblem`: why stray removal was refused (unmarked entries were left). */
  straysRefused?: string;
  /** Marked folders kept although absent from the set, because the platform's new entry for that id was rejected. */
  kept: string[];
  /** One user only: folders of the set that a person's own (unmarked) folder already holds. Left alone, logged as a warning. */
  conflicts: string[];
  failed: Array<{ folder: string; error: string }>;
}

const STAGING = '.os-skills-staging';

/** Read a small regular file without following a link at its last part. Null: missing, not a file, too large. */
function readSmall(file: string, max: number): string | null {
  let fd = -1;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > max) return null;
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) { const n = fs.readSync(fd, buf, off, st.size - off, off); if (n <= 0) break; off += n; }
    return buf.subarray(0, off).toString('utf-8');
  } catch { return null; } finally { if (fd >= 0) try { fs.closeSync(fd); } catch { /* closed */ } }
}

/** The marker of `<dir>/<folder>`, or null: the folder is not one the platform's sync wrote. */
export function readMarker(dir: string, folder: string): { id: string; etag: string } | null {
  if (!validFolder(folder)) return null;
  const at = path.join(dir, folder);
  try { if (!fs.lstatSync(at).isDirectory()) return null; } catch { return null; } // a link is never a marked folder
  const text = readSmall(path.join(at, OS_SKILL_MARKER), 4096);
  if (text === null) return null;
  try {
    const m = JSON.parse(text) as Record<string, unknown>;
    if (m?.managed_by !== OS_SKILL_MANAGED_BY) return null;
    return { id: typeof m.id === 'string' ? m.id : '', etag: typeof m.etag === 'string' ? m.etag : '' };
  } catch { return null; }
}

function writeFolder(dir: string, staging: string, s: OsSkill, mode: number): void {
  const target = path.join(dir, s.folder);
  if (path.dirname(target) !== dir) throw new Error('folder outside the skills dir'); // validFolder already makes this impossible
  const tmp = fs.mkdtempSync(path.join(staging, `${s.folder}-`));
  let old: string | null = null;
  try {
    fs.writeFileSync(path.join(tmp, OS_SKILL_FILE), renderSkillMd(s), { flag: 'wx', mode: mode & 0o666 });
    fs.writeFileSync(path.join(tmp, OS_SKILL_MARKER), renderMarker(s), { flag: 'wx', mode: mode & 0o666 });
    fs.chmodSync(tmp, mode);
    try {
      fs.lstatSync(target);
      old = path.join(staging, `old-${s.folder}-${crypto.randomBytes(4).toString('hex')}`);
      fs.renameSync(target, old);
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
    if (old) { try { fs.renameSync(old, target); old = null; } catch { /* the old one stays in staging */ } }
    throw e;
  } finally {
    if (old) try { fs.rmSync(old, { recursive: true, force: true }); } catch { /* the next run empties staging */ }
  }
}

/**
 * Make `target.dir` hold exactly the marked folders of `skills` (null: none). Writes a folder only when
 * its marker or its SKILL.md differs from what the set says; removes only marked folders; never follows
 * a link. Never throws for one folder: a failure is reported and the others go on.
 */
/**
 * Why `dir` must NOT be emptied of unmarked entries as root, or null when it is the real managed folder:
 * exactly DEFAULT_MANAGED_SKILLS_DIR, a directory and not a link, root-owned, mode 0755, and the target of
 * Claude Code's managed skills link. A wrong DISPATCH_CLAUDE_SKILLS_DIR then can never make the daemon
 * delete another folder's content.
 */
export function managedDirProblem(dir: string): string | null {
  if (path.resolve(dir) !== DEFAULT_MANAGED_SKILLS_DIR) return 'not_the_managed_path';
  let st: fs.Stats;
  try { st = fs.lstatSync(DEFAULT_MANAGED_SKILLS_DIR); } catch { return 'missing'; }
  if (st.isSymbolicLink() || !st.isDirectory()) return 'not_a_directory';
  if (st.uid !== 0) return 'not_root_owned';
  if ((st.mode & 0o777) !== 0o755) return 'mode';
  try { if (fs.realpathSync(CLAUDE_MANAGED_SKILLS_LINK) !== DEFAULT_MANAGED_SKILLS_DIR) return 'link'; } catch { return 'link'; }
  return null;
}

export interface ReconcileOptions {
  /** Ids whose new entry the box rejected: their installed (marked) folder is kept, not removed. */
  keepIds?: ReadonlySet<string>;
  /** Test seam: the managed-folder check (default `managedDirProblem`). */
  managedCheck?: (dir: string) => string | null;
}

export function reconcileSkills(target: OsSkillsTarget, skills: readonly OsSkill[] | null, opts: ReconcileOptions = {}): ReconcileResult {
  const result: ReconcileResult = { written: [], removed: [], strays: [], kept: [], conflicts: [], failed: [] };
  const want = skills ?? [];
  const dirMode = target.kind === 'managed' ? 0o755 : 0o700;
  const folderMode = 0o755; // the agent user reads the folders (files 0644)
  let dir: string;
  try {
    if (!want.length && !fs.existsSync(target.dir)) return result; // nothing to write, nothing to remove
    fs.mkdirSync(target.dir, { recursive: true, mode: dirMode });
    dir = fs.realpathSync(target.dir);
  } catch (e) {
    result.failed.push({ folder: '', error: (e as Error).message });
    return result;
  }
  const staging = path.join(path.dirname(dir), STAGING);
  try {
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { mode: 0o700 });
  } catch (e) {
    result.failed.push({ folder: '', error: (e as Error).message });
    return result;
  }
  let removeStrays = false;
  if (target.kind === 'managed') {
    const problem = (opts.managedCheck ?? managedDirProblem)(target.dir);
    if (problem) result.straysRefused = problem; else removeStrays = true;
  }
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch (e) { result.failed.push({ folder: '', error: (e as Error).message }); return result; }
  const marked = new Map<string, { id: string; etag: string }>();
  const present = new Set<string>();
  for (const n of names) {
    const m = validFolder(n) ? readMarker(dir, n) : null;
    if (m) { present.add(n); marked.set(n, m); continue; }
    if (removeStrays) {
      // The managed folder is root's and only this sync writes it: anything else in it (an unmarked
      // folder, a file, a link, a leftover) did not come from the platform. Removed, never followed.
      try { fs.rmSync(path.join(dir, n), { recursive: true, force: true }); result.strays.push(n); } catch (e) { result.failed.push({ folder: n, error: (e as Error).message }); }
      continue;
    }
    if (validFolder(n)) present.add(n); // one user (or a managed folder that failed its check): never touched
  }
  const wanted = new Set<string>();
  for (const s of want) {
    if (!validFolder(s.folder)) continue; // parseSkillsResponse already refused it; checked again before a write
    wanted.add(s.folder);
    const m = marked.get(s.folder);
    if (present.has(s.folder) && !m) { result.conflicts.push(s.folder); continue; }
    if (m && m.id === s.id && m.etag === s.etag
      && readSmall(path.join(dir, s.folder, OS_SKILL_FILE), MAX_BODY_BYTES + 8192) === renderSkillMd(s)
      && readSmall(path.join(dir, s.folder, OS_SKILL_MARKER), 4096) === renderMarker(s)) continue;
    try { writeFolder(dir, staging, s, folderMode); result.written.push(s.folder); } catch (e) { result.failed.push({ folder: s.folder, error: (e as Error).message }); }
  }
  for (const [folder, m] of marked) {
    if (wanted.has(folder)) continue;
    if (opts.keepIds?.has(m.id)) { result.kept.push(folder); continue; }
    try { fs.rmSync(path.join(dir, folder), { recursive: true, force: true }); result.removed.push(folder); } catch (e) { result.failed.push({ folder, error: (e as Error).message }); }
  }
  try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* the next run */ }
  return result;
}

// ── The sync ─────────────────────────────────────────────────────────────────

export type SyncOutcome =
  | 'disabled'      // not a hosted box
  | 'updated'       // 200: the set was applied
  | 'unchanged'     // 304: the last set was checked again
  | 'off'           // 404: every marked folder removed
  | 'unauthorized'  // 401: nothing done
  | 'kept';         // 5xx, a timeout, a bad body, an unknown contract: nothing done, a retry is scheduled

export interface SyncResult extends Partial<ReconcileResult> {
  outcome: SyncOutcome;
  status?: number;
  reason?: string;
  rejected?: number;
}

export type SyncReason = 'start' | 'spawn' | 'interval' | 'retry' | 'manual';

export interface OsSkillsSyncOptions {
  baseUrl?: string | null;
  headers: () => Record<string, string>;
  /** False: every call is a no-op (a local install, a build without the network). */
  enabled: boolean;
  target: OsSkillsTarget;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  intervalMs?: number;
  /** A spawn asks again only when the last ask began at least this long ago. */
  spawnGapMs?: number;
  retryMinMs?: number;
  retryMaxMs?: number;
  now?: () => number;
}

/** The platform's "no OS skills for this owner" answer: HTTP 404 with exactly `{"contract":1,"skills_off":true}` (other keys ignored). */
export function isSkillsOff(text: string | null): boolean {
  if (!text) return false;
  try {
    const o = JSON.parse(text) as Record<string, unknown> | null;
    return !!o && typeof o === 'object' && !Array.isArray(o) && o.contract === OS_SKILLS_CONTRACT && o.skills_off === true;
  } catch { return false; }
}

async function readLimited(res: Response, max: number): Promise<string | null> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) { try { await res.body?.cancel(); } catch { /* gone */ } return null; }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { try { await reader.cancel(); } catch { /* gone */ } return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

export class OsSkillsSync {
  private readonly baseUrl: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly intervalMs: number;
  private readonly spawnGapMs: number;
  private readonly retryMinMs: number;
  private readonly retryMaxMs: number;
  private readonly now: () => number;
  private lastEtag: string | null = null;
  private lastSet: OsSkill[] | null = null;
  /** Ids of the last 200 whose entries were rejected: their installed folders stay (see ReconcileOptions). */
  private lastKeepIds: Set<string> = new Set();
  private lastAskAt = 0;
  private lastLogged = '';
  private lastConflicts = '';
  private inFlight: Promise<SyncResult> | null = null;
  private interval: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private retryDelay: number;
  private stopped = false;

  constructor(private readonly opts: OsSkillsSyncOptions) {
    this.baseUrl = opts.baseUrl?.trim().replace(/\/+$/, '') || null;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.intervalMs = opts.intervalMs ?? 15 * 60_000;
    this.spawnGapMs = opts.spawnGapMs ?? 5_000;
    this.retryMinMs = opts.retryMinMs ?? 30_000;
    this.retryMaxMs = opts.retryMaxMs ?? 15 * 60_000;
    this.now = opts.now ?? Date.now;
    this.retryDelay = this.retryMinMs;
  }

  get enabled(): boolean { return this.opts.enabled && !!this.baseUrl && Object.keys(this.opts.headers()).length > 0; }

  get target(): OsSkillsTarget { return this.opts.target; }

  /** At daemon start: one ask now, then every 15 minutes. Returns the function that stops it. */
  start(): () => void {
    if (!this.enabled || this.stopped) return () => {};
    void this.refresh('start');
    if (!this.interval) {
      this.interval = setInterval(() => { void this.refresh('interval'); }, this.intervalMs);
      this.interval.unref?.();
    }
    return () => this.stop();
  }

  /** Before a thread spawn (sync caller): ask again in the background, coalesced and at most once per `spawnGapMs`. */
  beforeSpawn(): void {
    if (!this.enabled || this.stopped) return;
    if (this.inFlight || this.now() - this.lastAskAt < this.spawnGapMs) return;
    void this.refresh('spawn');
  }

  stop(): void {
    this.stopped = true;
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /** One ask and its consequence. Never throws. Concurrent calls share one request. */
  refresh(reason: SyncReason = 'manual'): Promise<SyncResult> {
    if (!this.enabled) return Promise.resolve({ outcome: 'disabled' });
    if (this.inFlight) return this.inFlight;
    this.lastAskAt = this.now();
    const run = this.ask().then((r) => { this.after(r, reason); return r; }, (e) => {
      const r: SyncResult = { outcome: 'kept', reason: (e as Error)?.message || 'failed' };
      this.after(r, reason);
      return r;
    });
    this.inFlight = run.finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private async ask(): Promise<SyncResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = { ...this.opts.headers(), accept: 'application/json' };
      if (this.lastEtag && this.lastSet) headers['if-none-match'] = `"${this.lastEtag}"`;
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl}/api/dispatch/skills?contract=${OS_SKILLS_CONTRACT}`, { method: 'GET', headers, redirect: 'error', signal: controller.signal }); // a redirect would carry the box headers elsewhere
      } catch (e) {
        return { outcome: 'kept', reason: (e as Error)?.name === 'AbortError' ? 'timeout' : 'network' };
      }
      const drain = async () => { try { await res.body?.cancel(); } catch { /* gone */ } };
      if (res.status === 401) { await drain(); return { outcome: 'unauthorized', status: 401 }; }
      if (res.status === 404) {
        // Only the platform's explicit "off" answer removes the skills. A bare 404 (a route that is
        // missing, a rollback, a proxy's page) keeps everything.
        let text: string | null = null;
        try { text = await readLimited(res, 4096); } catch { text = null; }
        if (!isSkillsOff(text)) return { outcome: 'kept', status: 404, reason: 'not_found' };
        this.lastEtag = null;
        this.lastSet = [];
        this.lastKeepIds = new Set();
        return { outcome: 'off', status: 404, ...reconcileSkills(this.opts.target, null) };
      }
      if (res.status === 304) {
        await drain();
        if (!this.lastSet) return { outcome: 'kept', status: 304, reason: 'no_set' };
        return { outcome: 'unchanged', status: 304, ...reconcileSkills(this.opts.target, this.lastSet, { keepIds: this.lastKeepIds }) };
      }
      if (res.status !== 200) { await drain(); return { outcome: 'kept', status: res.status, reason: 'status' }; }
      let text: string | null;
      try { text = await readLimited(res, MAX_RESPONSE_BYTES); } catch (e) {
        return { outcome: 'kept', status: 200, reason: (e as Error)?.name === 'AbortError' ? 'timeout' : 'read' };
      }
      if (text === null) return { outcome: 'kept', status: 200, reason: 'too_large' };
      const parsed = parseSkillsResponse(text);
      if (parsed.kind === 'contract') return { outcome: 'kept', status: 200, reason: `contract:${String(parsed.contract).slice(0, 16)}` };
      if (parsed.kind === 'bad') return { outcome: 'kept', status: 200, reason: parsed.reason };
      // An id whose new entry was rejected keeps the folder it already has (a bad update must not uninstall it).
      const keepIds = new Set(parsed.rejected.map((r) => r.id).filter((id): id is string => !!id && !parsed.skills.some((s) => s.id === id)));
      const applied = reconcileSkills(this.opts.target, parsed.skills, { keepIds });
      this.lastSet = parsed.skills;
      this.lastKeepIds = keepIds;
      // A folder that could not be written is asked for again in full next time (no If-None-Match).
      this.lastEtag = applied.failed.length ? null : parsed.etag;
      return { outcome: 'updated', status: 200, rejected: parsed.rejected.length, ...applied };
    } finally {
      clearTimeout(timer);
    }
  }

  private after(r: SyncResult, reason: SyncReason): void {
    if (r.conflicts) {
      const now = [...r.conflicts].sort().join(',');
      if (now && now !== this.lastConflicts) {
        boxLog('os.skills.blocked', { folders: r.conflicts, message: 'A skill folder of the person holds the name of a platform skill; the platform skill is not installed until that folder is renamed or removed.' }, 'warn');
        console.warn(`OS skills: ${r.conflicts.length} platform skill(s) blocked by a folder of the same name in ${this.opts.target.dir}: ${r.conflicts.join(', ')}`);
      }
      this.lastConflicts = now;
    }
    if (r.outcome === 'kept' || (r.failed?.length ?? 0) > 0) this.scheduleRetry();
    else this.retryDelay = this.retryMinMs;
    const changed = (r.written?.length ?? 0) + (r.removed?.length ?? 0) + (r.strays?.length ?? 0) > 0;
    const key = `${r.outcome}|${r.status ?? ''}|${r.reason ?? ''}|${r.straysRefused ?? ''}|${r.kept?.join(',') ?? ''}|${r.conflicts?.length ?? 0}|${r.failed?.length ?? 0}|${r.rejected ?? 0}`;
    if (!changed && key === this.lastLogged) return;
    this.lastLogged = key;
    const problem = r.outcome === 'kept' || !!r.straysRefused || (r.kept?.length ?? 0) > 0 || (r.failed?.length ?? 0) > 0 || (r.conflicts?.length ?? 0) > 0 || (r.rejected ?? 0) > 0;
    boxLog('os.skills', {
      outcome: r.outcome, trigger: reason, target: this.opts.target.kind,
      ...(r.status !== undefined ? { status: r.status } : {}),
      ...(r.reason ? { reason: r.reason } : {}),
      ...(r.written ? { written: r.written.length } : {}),
      ...(r.removed ? { removed: r.removed.length } : {}),
      ...(r.strays?.length ? { strays: r.strays.length } : {}),
      ...(r.straysRefused ? { straysRefused: r.straysRefused } : {}),
      ...(r.kept?.length ? { keptRejected: r.kept } : {}),
      ...(r.conflicts?.length ? { conflicts: r.conflicts } : {}),
      ...(r.failed?.length ? { failed: r.failed.map((f) => f.folder) } : {}),
      ...(r.rejected ? { rejected: r.rejected } : {}),
      ...(this.lastSet ? { skills: this.lastSet.length } : {}),
    }, problem ? 'warn' : 'info');
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer) return;
    const delay = this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, this.retryMaxMs);
    this.retryTimer = setTimeout(() => { this.retryTimer = null; void this.refresh('retry'); }, delay);
    this.retryTimer.unref?.();
  }
}
