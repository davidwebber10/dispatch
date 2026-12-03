import fs from 'node:fs';
import path from 'node:path';
import type { MarketplaceService } from './marketplaces.js';
import { privsep } from '../privsep/config.js';

/**
 * Skills (docs/superpowers/specs/2026-11-07-plugins-design.md, section 8): `dir/<id>/` with a
 * `skill.json` and a `SKILL.md`, local or installed from a marketplace. Skills are on demand (the way
 * Claude Code does it): a thread's system prompt gets one short `## Skills` index, one line per
 * enabled skill with its id, description and (except under privilege separation) the absolute path
 * of its SKILL.md. The model calls the `skill_read` tool (or opens the file) when the task matches;
 * no skill text is in the prompt.
 * Dispatch never writes into a project for this. A skill is enabled globally (the default) and may
 * be switched off for one project.
 */
export interface SkillRow { id: string; name: string; version: string; description: string | null; harnesses: string[] | null; /** Only these projects get it (skill.json `projects`); null = every project. */ projects: string[] | null; folder: string; install: { marketplace: string; version: string; commit: string; installedAt: string } | null; enabled: boolean; enabledHere?: boolean; text: string; error?: string }
interface State { disabled: string[]; projects: Record<string, { off: string[] }> }

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const INSTALL_FILE = '.dispatch-install.json';
/** `skill_read` returns at most this much of a SKILL.md; the path (when given) lets the model read the rest. */
export const SKILL_TEXT_MAX = 256 * 1024;
/** One index line holds at most this much of a skill's description. */
export const SKILL_INDEX_DESC_MAX = 200;
/** The index lists at most this many skills; the rest are named by `skill_list`. */
export const SKILL_INDEX_MAX = 100;
/**
 * A skill as a thread may read it (`skill_read`). `folder` and `path` are left out when the reader
 * cannot open them: under privilege separation (the skills dir is in the root-only state dir) and
 * for a plugin key.
 */
export interface SkillRead { id: string; name: string; folder?: string; path?: string; text: string; truncated: boolean }
/** The most a created skill's SKILL.md may hold (coach spec section 4.8). */
export const SKILL_BODY_MAX = 64 * 1024;
export interface SkillDraft { id: string; name: string; description: string; body: string; projects?: string[] }

export class SkillsService {
  constructor(readonly dir: string, private readonly stateFile: string, private readonly markets: MarketplaceService) {}

  /** Every skill, by id; with `sessionId`, `enabledHere` says whether that project gets it. */
  list(sessionId?: string): SkillRow[] {
    let ids: string[] = [];
    try { ids = fs.readdirSync(this.dir).filter((n) => ID_RE.test(n)).sort(); } catch { return []; }
    const state = this.readState();
    const out: SkillRow[] = [];
    for (const id of ids) {
      const folder = path.join(this.dir, id);
      let meta: Record<string, unknown> | null = null;
      try { meta = JSON.parse(fs.readFileSync(path.join(folder, 'skill.json'), 'utf8')) as Record<string, unknown>; } catch { meta = null; }
      let text = '';
      try { text = fs.readFileSync(path.join(folder, 'SKILL.md'), 'utf8'); } catch { text = ''; }
      const enabled = !state.disabled.includes(id);
      const projects = Array.isArray(meta?.projects) ? (meta!.projects as unknown[]).filter((p): p is string => typeof p === 'string') : null;
      const row: SkillRow = {
        id, name: typeof meta?.name === 'string' ? meta.name : id, version: typeof meta?.version === 'string' ? meta.version : '0.0.0',
        description: typeof meta?.description === 'string' ? meta.description : null,
        harnesses: Array.isArray(meta?.harnesses) ? (meta!.harnesses as unknown[]).filter((h): h is string => typeof h === 'string') : null,
        projects, folder, install: this.readInstall(folder), enabled, text,
        ...(sessionId !== undefined ? { enabledHere: enabled && !(state.projects[sessionId]?.off ?? []).includes(id) && (!projects || projects.includes(sessionId)) } : {}),
        ...(!meta ? { error: 'no skill.json in the folder' } : !text ? { error: 'no SKILL.md in the folder' } : {}),
      };
      out.push(row);
    }
    return out;
  }

  /**
   * The skills a project's thread gets on one harness: enabled globally, not switched off for the
   * project, listed for it (`projects`) and for the harness (`harnesses`). A null project means no
   * project filter (a thread without a project). A null harness means no harness filter.
   */
  enabledFor(sessionId: string | null, harness: string | null): SkillRow[] {
    return this.list(sessionId ?? undefined).filter((s) => !s.error && s.enabled
      && !(sessionId && s.enabledHere === false)
      && !(harness && s.harnesses && !s.harnesses.includes(harness)));
  }

  /**
   * The prompt block for a project's thread on one harness: one short `## Skills` index (no skill
   * text), or nothing when no skill is enabled. Each line: name, id, description (cut), SKILL.md path.
   * Under privilege separation the agent user cannot open the skills dir (it is in the root-only
   * state dir), so the lines have no path and the model is told to call `skill_read`.
   */
  injection(sessionId: string | null, harness: string): string[] {
    const paths = privsep() === null;
    const rows = this.enabledFor(sessionId, harness);
    if (!rows.length) return [];
    const oneLine = (v: string): string => v.replace(/\s+/g, ' ').trim();
    const lines = rows.slice(0, SKILL_INDEX_MAX).map((s) => {
      let desc = oneLine(s.description ?? '');
      if (desc.length > SKILL_INDEX_DESC_MAX) desc = `${desc.slice(0, SKILL_INDEX_DESC_MAX - 1).trimEnd()}…`;
      return `- ${oneLine(s.name.split('\n')[0]) || s.id} (id: ${s.id})${desc ? `: ${desc}` : ''}${paths ? ` — file: ${path.join(realFolder(s.folder), 'SKILL.md')}` : ''}`;
    });
    if (rows.length > SKILL_INDEX_MAX) lines.push(`- … and ${rows.length - SKILL_INDEX_MAX} more: call skill_list to see them.`);
    const how = paths
      ? 'When a task matches a skill\'s description, call the skill_read tool with its id (or open its SKILL.md) and follow it. The skill\'s other files are in the same folder.'
      : 'When a task matches a skill\'s description, call the skill_read tool with its id and follow it.';
    return [`## Skills\n\n${how}\n\n${lines.join('\n')}`];
  }

  /**
   * One skill's full SKILL.md for a project's thread (`skill_read`), or null when the skill does not
   * exist or is not enabled for that project (and harness, when one is named). With `paths` false
   * (the default under privilege separation) the answer has no folder or path and names no file.
   */
  read(id: string, sessionId: string | null, harness: string | null = null, paths: boolean = privsep() === null): SkillRead | null {
    if (!ID_RE.test(id)) return null;
    const s = this.enabledFor(sessionId, harness).find((r) => r.id === id);
    if (!s) return null;
    const folder = realFolder(s.folder);
    const file = path.join(folder, 'SKILL.md');
    const truncated = s.text.length > SKILL_TEXT_MAX;
    const text = truncated ? `${s.text.slice(0, SKILL_TEXT_MAX)}\n\n[cut: the skill text is longer than ${SKILL_TEXT_MAX} characters${paths ? `; read the rest in ${file}` : ''}]` : s.text;
    return { id: s.id, name: s.name.split('\n')[0].trim(), ...(paths ? { folder, path: file } : {}), text, truncated };
  }

  async install(slug: string, id: string): Promise<SkillRow> {
    if (!ID_RE.test(id)) throw new Error('bad id');
    const m = this.markets.get(slug);
    if (!m) throw new Error('unknown marketplace');
    if (this.list().some((s) => s.id === id)) throw new Error(`"${id}" is already installed`);
    await this.markets.pull(slug);
    const entry = (await this.markets.catalog()).find((e) => e.marketplace === slug && e.kind === 'skill' && e.id === id);
    if (!entry) throw new Error(`"${id}" is not in the marketplace`);
    const commit = await this.markets.head(slug);
    const exported = await this.markets.folderAt(slug, id, commit ?? 'HEAD', 'skill');
    fs.mkdirSync(this.dir, { recursive: true });
    fs.cpSync(exported, path.join(this.dir, id), { recursive: true });
    fs.rmSync(exported, { recursive: true, force: true });
    fs.writeFileSync(path.join(this.dir, id, INSTALL_FILE), JSON.stringify({ marketplace: m.url, version: entry.version, commit: commit ?? '', installedAt: new Date().toISOString() }, null, 2) + '\n');
    return this.list().find((s) => s.id === id)!;
  }

  /**
   * A new local skill from a draft (coach spec section 4.8: the Coach's "Create skill"): writes
   * `<id>/SKILL.md` and `skill.json`, and enables it. Throws 'bad …' for a bad draft and
   * 'already installed' for an id that exists. `projects` limits it to those projects.
   */
  create(d: SkillDraft): SkillRow {
    if (!ID_RE.test(d.id)) throw new Error('bad id: a lower-case slug (letters, digits, dashes), up to 64');
    const name = typeof d.name === 'string' ? d.name.trim() : '';
    if (!name || name.length > 120 || name.includes('\n')) throw new Error('bad name: one line, up to 120 characters');
    const description = typeof d.description === 'string' ? d.description.trim() : '';
    if (description.length > 300) throw new Error('bad description: up to 300 characters');
    if (typeof d.body !== 'string' || !d.body.trim()) throw new Error('bad body: SKILL.md text is required');
    if (Buffer.byteLength(d.body, 'utf8') > SKILL_BODY_MAX) throw new Error(`bad body: at most ${SKILL_BODY_MAX} bytes`);
    if (d.projects !== undefined && !(Array.isArray(d.projects) && d.projects.every((p) => typeof p === 'string' && p.length > 0 && p.length <= 120))) throw new Error('bad projects: a list of project ids');
    if (fs.existsSync(path.join(this.dir, d.id))) throw new Error(`"${d.id}" is already installed`);
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(this.dir, `.new-${d.id}-`));
    try {
      const meta: Record<string, unknown> = { id: d.id, name, version: '1.0.0', description: description || null, ...(d.projects && d.projects.length ? { projects: [...new Set(d.projects)] } : {}) };
      fs.writeFileSync(path.join(tmp, 'skill.json'), JSON.stringify(meta, null, 2) + '\n');
      fs.writeFileSync(path.join(tmp, 'SKILL.md'), d.body.replace(/\s+$/, '') + '\n');
      fs.renameSync(tmp, path.join(this.dir, d.id));
    } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
    this.setEnabled(d.id, true);
    return this.list().find((s) => s.id === d.id)!;
  }

  remove(id: string): void {
    if (!ID_RE.test(id) || !this.list().some((s) => s.id === id)) throw new Error('unknown skill');
    fs.rmSync(path.join(this.dir, id), { recursive: true, force: true });
    const state = this.readState();
    state.disabled = state.disabled.filter((x) => x !== id);
    for (const p of Object.values(state.projects)) p.off = p.off.filter((x) => x !== id);
    this.writeState(state);
  }

  /** Global when no project is named; for one project otherwise (a project switch never turns a skill on globally). */
  setEnabled(id: string, on: boolean, sessionId?: string): void {
    const state = this.readState();
    if (!sessionId) {
      state.disabled = on ? state.disabled.filter((x) => x !== id) : [...new Set([...state.disabled, id])];
    } else {
      const p = state.projects[sessionId] ?? { off: [] };
      p.off = on ? p.off.filter((x) => x !== id) : [...new Set([...p.off, id])];
      if (p.off.length) state.projects[sessionId] = p; else delete state.projects[sessionId];
    }
    this.writeState(state);
  }

  private readInstall(folder: string): SkillRow['install'] {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(folder, INSTALL_FILE), 'utf8')) as Record<string, unknown>;
      return typeof raw.marketplace === 'string' && typeof raw.version === 'string' ? { marketplace: raw.marketplace, version: raw.version, commit: String(raw.commit ?? ''), installedAt: String(raw.installedAt ?? '') } : null;
    } catch { return null; }
  }
  private readState(): State {
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as Partial<State>;
      const projects: State['projects'] = {};
      if (raw.projects && typeof raw.projects === 'object') for (const [k, v] of Object.entries(raw.projects)) if (v && Array.isArray((v as { off?: unknown }).off)) projects[k] = { off: (v as { off: unknown[] }).off.filter((x): x is string => typeof x === 'string') };
      return { disabled: Array.isArray(raw.disabled) ? raw.disabled.filter((x): x is string => typeof x === 'string') : [], projects };
    } catch { return { disabled: [], projects: {} }; }
  }
  private writeState(s: State): void {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    fs.writeFileSync(this.stateFile, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
  }
}

function realFolder(folder: string): string {
  try { return fs.realpathSync(folder); } catch { return folder; }
}
