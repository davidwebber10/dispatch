import type Database from 'better-sqlite3';
import * as appState from '../db/app-state.js';
import { AGENT_TYPES, type AgentType } from '../providers/agent-types.js';
import { OPENCODE_DEFAULT_MODELS, type OpencodeModel } from '../providers/opencode.js';
import { isHostedBox } from '../os/hosted-mode.js';
import { hostedSpinnerVerbs } from './word-sets.js';
import { isApprovals, type Approvals } from '../os/approvals.js';
import { harnessFeatures } from '../providers/catalog.js';

/**
 * Per-harness preferences, persisted DAEMON-side (one app_state JSON blob, the
 * routes/servers.ts pattern) — NOT web localStorage, because the daemon itself needs them
 * at spawn time: an opencode thread resolves its OpenRouter key by the configured secret
 * name on respawn after a daemon restart, when no browser is anywhere in the loop.
 *
 * Only settings that ACT today:
 *   defaultModel  every harness — preselected in the New Thread modal; for opencode it is
 *                 also the daemon-side fallback when a thread is created without a pick.
 *   defaultMode   claude-code/codex only (the two-mode harnesses) — preselected transport.
 *   keySecret     opencode only — the DOPPLER SECRET NAME holding the OpenRouter key. The
 *                 name is stored, never the key; the daemon resolves the value via
 *                 SecretsService.getSecret at env-refresh time (transcription's pattern).
 *   models        opencode only — the models the New Thread picker offers, in order. Absent
 *                 ⇒ the curated OPENCODE_DEFAULT_MODELS. Stored whole (a PUT replaces the
 *                 list), because OpenRouter's catalog is hundreds of ids and which handful
 *                 a user wants is a preference, not something to derive.
 *   skipAgentSummaries  claude-code only — preload the agent_summary off-switch into every
 *                 Claude Code thread (providers/claude-agent-summary.ts). Absent ⇒ ON: the
 *                 summaries cost a large share of spend for a status line nobody reads.
 *   defaultApprovals  a harness with its own auto mode (Claude Code): what its threads start with when the
 *                 thread has no saved choice: smart (auto mode), ask, or auto (skip permissions). Absent ⇒ smart.
 *   autoArchiveMs every harness — when set, the New Thread modal opens with auto-archive
 *                 on at this inactivity deadline. Absent ⇒ the toggle starts off.
 *   spinnerVerbs  claude-code only — the words shown while Claude works ("Flibbertigibbeting…").
 *                 Passed to every Claude Code thread as its `spinnerVerbs` setting (CLI threads),
 *                 and used by the web's own working indicator (Pretty threads). 'replace' shows
 *                 only these; 'append' adds them to Claude's own. Absent ⇒ Claude's defaults.
 */
export interface HarnessSettings {
  defaultModel?: string;
  defaultMode?: 'cli' | 'pretty';
  keySecret?: string;
  models?: OpencodeModel[];
  skipAgentSummaries?: boolean;
  /** A harness with its own auto mode only (catalog `autoMode`): the approvals its threads start with. Absent: auto mode. */
  defaultApprovals?: Approvals;
  autoArchiveMs?: number;
  spinnerVerbs?: SpinnerVerbs;
  /** claude-code only — the user's own named word sets, offered next to the built-in ones in Settings. */
  spinnerSets?: SpinnerSet[];
}

export interface SpinnerSet { name: string; words: string[] }
const MAX_SETS = 30;
const MAX_SET_NAME = 30;

/** Named sets: each name trimmed and unique (case-insensitive, first wins), words cleaned as for spinnerVerbs. */
export function pickSpinnerSets(v: unknown): SpinnerSet[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const seen = new Set<string>();
  const out: SpinnerSet[] = [];
  for (const item of v) {
    if (!item || typeof item !== 'object') continue;
    const name = pickString((item as Record<string, unknown>).name);
    const words = pickSpinnerVerbs({ mode: 'replace', verbs: (item as Record<string, unknown>).words })?.verbs;
    if (!name || name.length > MAX_SET_NAME || !words || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push({ name, words });
    if (out.length >= MAX_SETS) break;
  }
  return out.length ? out : undefined;
}

export interface SpinnerVerbs { mode: 'append' | 'replace'; verbs: string[] }

/** A word longer than this, or more words than this, is a paste accident, not a preference. */
const MAX_VERB_CHARS = 40;
const MAX_VERBS = 60;

/** Trimmed, de-duplicated, non-empty words, with any trailing dots dropped (the CLI adds its own). */
export function pickSpinnerVerbs(v: unknown): SpinnerVerbs | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const rec = v as Record<string, unknown>;
  if (rec.mode !== 'append' && rec.mode !== 'replace') return undefined;
  if (!Array.isArray(rec.verbs)) return undefined;
  const seen = new Set<string>();
  const verbs: string[] = [];
  for (const w of rec.verbs) {
    if (typeof w !== 'string') continue;
    const t = w.trim().replace(/(\.|…)+$/, '').trim();
    if (!t || t.length > MAX_VERB_CHARS || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    verbs.push(t);
    if (verbs.length >= MAX_VERBS) break;
  }
  return verbs.length ? { mode: rec.mode, verbs } : undefined;
}

export type AllHarnessSettings = Partial<Record<AgentType, HarnessSettings>>;

const STATE_KEY = 'harness_settings';

/** Longest auto-archive default accepted: a year. Anything past that is a typo. */
const MAX_AUTO_ARCHIVE_MS = 365 * 86_400_000;

/** The secret name used when the user never configured one. */
export const OPENCODE_DEFAULT_KEY_SECRET = 'OPENROUTER_API_KEY';

const pickString = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** Keep the well-formed `{label, model}` entries, trimmed, first occurrence of an id wins. */
function pickModels(v: unknown): OpencodeModel[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const seen = new Set<string>();
  const out: OpencodeModel[] = [];
  for (const item of v) {
    if (!item || typeof item !== 'object') continue;
    const model = pickString((item as Record<string, unknown>).model);
    const label = pickString((item as Record<string, unknown>).label);
    if (!model || !label || seen.has(model)) continue;
    seen.add(model);
    out.push({ label, model });
  }
  return out.length ? out : undefined;
}

function sanitize(raw: unknown): AllHarnessSettings {
  if (!raw || typeof raw !== 'object') return {};
  const out: AllHarnessSettings = {};
  for (const type of AGENT_TYPES) {
    const h = (raw as Record<string, unknown>)[type];
    if (!h || typeof h !== 'object') continue;
    const rec = h as Record<string, unknown>;
    const entry: HarnessSettings = {};
    const model = pickString(rec.defaultModel);
    if (model) entry.defaultModel = model;
    if (rec.defaultMode === 'cli' || rec.defaultMode === 'pretty') entry.defaultMode = rec.defaultMode;
    const secret = pickString(rec.keySecret);
    if (secret) entry.keySecret = secret;
    const models = type === 'opencode' ? pickModels(rec.models) : undefined;
    if (models) entry.models = models;
    if (type === 'claude-code' && typeof rec.skipAgentSummaries === 'boolean') entry.skipAgentSummaries = rec.skipAgentSummaries;
    if (harnessFeatures(type).autoMode && isApprovals(rec.defaultApprovals)) entry.defaultApprovals = rec.defaultApprovals;
    const spinner = type === 'claude-code' ? pickSpinnerVerbs(rec.spinnerVerbs) : undefined;
    if (spinner) entry.spinnerVerbs = spinner;
    const sets = type === 'claude-code' ? pickSpinnerSets(rec.spinnerSets) : undefined;
    if (sets) entry.spinnerSets = sets;
    const archive = rec.autoArchiveMs;
    if (typeof archive === 'number' && Number.isInteger(archive) && archive >= 60_000 && archive <= MAX_AUTO_ARCHIVE_MS) entry.autoArchiveMs = archive;
    if (Object.keys(entry).length) out[type] = entry;
  }
  return out;
}

export function readHarnessSettings(db: Database.Database): AllHarnessSettings {
  const stored = appState.get(db, STATE_KEY);
  if (stored == null) return {};
  try { return sanitize(JSON.parse(stored)); } catch { return {}; }
}

/** Merge PATCH semantics per harness: an object merges field-wise; explicit null clears a
 *  field. Unknown harness keys and unknown fields are dropped, never stored. */
export function updateHarnessSettings(db: Database.Database, patch: unknown): AllHarnessSettings {
  const current = readHarnessSettings(db);
  if (patch && typeof patch === 'object') {
    for (const type of AGENT_TYPES) {
      const p = (patch as Record<string, unknown>)[type];
      if (p === undefined) continue;
      const merged: Record<string, unknown> = { ...(current[type] ?? {}) };
      if (p && typeof p === 'object') {
        for (const field of ['defaultModel', 'defaultMode', 'keySecret', 'models', 'skipAgentSummaries', 'defaultApprovals', 'autoArchiveMs', 'spinnerVerbs', 'spinnerSets'] as const) {
          const v = (p as Record<string, unknown>)[field];
          if (v === undefined) continue;
          if (v === null) delete merged[field];
          else merged[field] = v;
        }
      }
      current[type] = merged as HarnessSettings;
    }
  }
  const clean = sanitize(current);
  appState.set(db, STATE_KEY, JSON.stringify(clean));
  return clean;
}

/** The models the OpenCode picker offers: the user's list, else the curated defaults. */
export function opencodeModels(db: Database.Database): OpencodeModel[] {
  return readHarnessSettings(db).opencode?.models ?? [...OPENCODE_DEFAULT_MODELS];
}

/** The Doppler secret name for the OpenCode/OpenRouter key. */
export function opencodeKeySecretName(db: Database.Database): string {
  return readHarnessSettings(db).opencode?.keySecret ?? OPENCODE_DEFAULT_KEY_SECRET;
}

/** Whether Claude Code threads preload the agent_summary off-switch. On unless turned off. */
export function skipClaudeAgentSummaries(db: Database.Database): boolean {
  return readHarnessSettings(db)['claude-code']?.skipAgentSummaries ?? true;
}

/** The saved default approvals of a harness (approvalsForThread), or undefined for the built-in default. */
export function defaultApprovalsOf(db: Database.Database, type: string): Approvals | undefined {
  return readHarnessSettings(db)[type as AgentType]?.defaultApprovals;
}

/** The spinner words every Claude Code thread is started with, or undefined for Claude's own. */
export function claudeSpinnerVerbs(db: Database.Database, hosted: boolean = isHostedBox()): SpinnerVerbs | undefined {
  return withHostedDefaults(readHarnessSettings(db), hosted)['claude-code']?.spinnerVerbs;
}

/**
 * The settings as the daemon USES and SHOWS them. On a hosted box a person who chose no words gets
 * the POLYWOOD set (mode `replace`) for the "Working…" indicator; the image's managed Claude Code
 * policy has the same words. Never written back: a saved choice stays the person's own.
 */
export function withHostedDefaults(settings: AllHarnessSettings, hosted: boolean = isHostedBox(), defaults: () => SpinnerVerbs | null = hostedSpinnerVerbs): AllHarnessSettings {
  if (!hosted || settings['claude-code']?.spinnerVerbs) return settings;
  const verbs = defaults();
  if (!verbs) return settings;
  return { ...settings, 'claude-code': { ...(settings['claude-code'] ?? {}), spinnerVerbs: verbs } };
}
