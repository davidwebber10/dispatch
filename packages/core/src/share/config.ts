// The share server settings (spec "Daemon › config"): the relay URL and the owner secret in
// `<dataDir>/share-server.json` (mode 0600), and the share modal's defaults. The secret never leaves
// the daemon: the web sees `configured` and the URL only.
import fs from 'node:fs';
import path from 'node:path';
import { LIMITS, type ShareMode } from './protocol.js';
import { DEFAULT_SHARE_TOOLS } from './tool-gate.js';
import { APPROVAL_MODES, DEFAULT_APPROVAL, type ApprovalMode } from './pipeline.js';

export interface ShareDefaults { mode: ShareMode; minutes: number | null; tools: string[]; approval: ApprovalMode }
export interface ShareServerSettings { configured: boolean; url: string | null; defaults: ShareDefaults }
export interface ShareServerFile { url: string | null; secret: string | null; defaults?: Partial<ShareDefaults> }
export interface ShareServerUpdate { url?: string | null; secret?: string | null; defaults?: Partial<ShareDefaults> }

export const SHARE_SERVER_FILE = 'share-server.json';
export const DEFAULT_SHARE_MINUTES = 120;
/** The longest finite share: 365 days. */
export const MAX_SHARE_MINUTES = 365 * 24 * 60;

export class ShareInputError extends Error {
  readonly status = 400;
  constructor(message: string) { super(message); this.name = 'ShareInputError'; }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The server URL as saved: https (or http on this computer only), no path, no trailing slash. */
export function normalizeServerUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new ShareInputError('The server URL is not a valid URL.'); }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) {
    throw new ShareInputError('The server URL must start with https:// (plain http only for this computer).');
  }
  if (u.username || u.password || u.search || u.hash) throw new ShareInputError('The server URL must have no user, query or fragment.');
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
}

export function validMinutes(v: unknown): v is number | null {
  return v === null || (typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= MAX_SHARE_MINUTES);
}

export function validApproval(v: unknown): v is ApprovalMode {
  return typeof v === 'string' && (APPROVAL_MODES as readonly string[]).includes(v);
}

export function validTools(v: unknown): v is string[] {
  return Array.isArray(v) && v.length <= LIMITS.toolsMax && v.every((t) => typeof t === 'string' && t.length > 0 && t.length <= 200);
}

function cleanDefaults(d: Partial<ShareDefaults> | undefined): ShareDefaults {
  return {
    mode: d?.mode === 'interact' ? 'interact' : 'view',
    minutes: d && validMinutes(d.minutes) ? d.minutes : DEFAULT_SHARE_MINUTES,
    tools: d && validTools(d.tools) ? [...d.tools] : [...DEFAULT_SHARE_TOOLS],
    approval: d && validApproval(d.approval) ? d.approval : DEFAULT_APPROVAL,
  };
}

export class ShareServerConfigStore {
  readonly file: string;
  constructor(dataDir: string) { this.file = path.join(dataDir, SHARE_SERVER_FILE); }

  read(): { url: string | null; secret: string | null; defaults: ShareDefaults } {
    let raw: ShareServerFile | null = null;
    try { raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as ShareServerFile; } catch { /* no file yet */ }
    return {
      url: typeof raw?.url === 'string' && raw.url ? raw.url : null,
      secret: typeof raw?.secret === 'string' && raw.secret ? raw.secret : null,
      defaults: cleanDefaults(raw?.defaults),
    };
  }

  settings(): ShareServerSettings {
    const c = this.read();
    return { configured: !!(c.url && c.secret), url: c.url, defaults: c.defaults };
  }

  update(body: ShareServerUpdate): ShareServerSettings {
    const cur = this.read();
    const next = { ...cur };
    if (body.url !== undefined) next.url = body.url === null || body.url === '' ? null : normalizeServerUrl(String(body.url));
    if (body.secret !== undefined) {
      if (body.secret === null || body.secret === '') next.secret = null;
      else if (typeof body.secret !== 'string' || body.secret.length < 32 || body.secret.length > 512 || /\s/.test(body.secret)) {
        throw new ShareInputError('The owner secret must be at least 32 characters, with no spaces.');
      } else next.secret = body.secret;
    }
    if (body.defaults !== undefined) {
      const d = body.defaults ?? {};
      if (typeof d !== 'object' || Array.isArray(d)) throw new ShareInputError('defaults must be an object.');
      if (d.mode !== undefined && d.mode !== 'view' && d.mode !== 'interact') throw new ShareInputError('defaults.mode must be "view" or "interact".');
      if (d.minutes !== undefined && !validMinutes(d.minutes)) throw new ShareInputError('defaults.minutes must be a positive whole number or null.');
      if (d.tools !== undefined && !validTools(d.tools)) throw new ShareInputError('defaults.tools must be a list of tool names.');
      if (d.approval !== undefined && !validApproval(d.approval)) throw new ShareInputError('defaults.approval must be "ask", "filter" or "allow".');
      next.defaults = { ...cur.defaults, ...d } as ShareDefaults;
    }
    this.write(next);
    return this.settings();
  }

  write(c: { url: string | null; secret: string | null; defaults: ShareDefaults }): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(c, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch { /* a file system without modes */ }
  }
}

export interface ShareServerTest { ok: boolean; version?: string; error?: string }

/** Settings → Sharing → Test connection: GET /api/health, then GET /api/owner with the secret. */
export async function testShareServer(c: { url: string | null; secret: string | null }, fetchImpl: typeof fetch = fetch): Promise<ShareServerTest> {
  if (!c.url || !c.secret) return { ok: false, error: 'Set the server URL and the owner secret first.' };
  let version: string | undefined;
  try {
    const h = await fetchImpl(`${c.url}/api/health`, { signal: AbortSignal.timeout(10_000) });
    if (!h.ok) return { ok: false, error: `The server answered ${h.status} to /api/health.` };
    const body = (await h.json().catch(() => null)) as { ok?: unknown; version?: unknown } | null;
    if (!body || body.ok !== true) return { ok: false, error: 'The server is not a Dispatch share server.' };
    if (typeof body.version === 'string') version = body.version;
  } catch (err) {
    return { ok: false, error: `Cannot reach the server: ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    const o = await fetchImpl(`${c.url}/api/owner`, { headers: { Authorization: `Bearer ${c.secret}` }, signal: AbortSignal.timeout(10_000) });
    if (o.status === 401) return { ok: false, ...(version ? { version } : {}), error: 'The server refused the owner secret.' };
    if (!o.ok) return { ok: false, ...(version ? { version } : {}), error: `The server answered ${o.status} to /api/owner.` };
  } catch (err) {
    return { ok: false, ...(version ? { version } : {}), error: `Cannot reach the server: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { ok: true, ...(version ? { version } : {}) };
}
