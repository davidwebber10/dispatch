import type Database from 'better-sqlite3';
import * as appState from '../db/app-state.js';

/**
 * Two small preferences that are the SAME ON EVERY DEVICE, persisted daemon-side (one app_state
 * JSON blob each, the harness-settings pattern). Both used to live in each browser's
 * localStorage, so a phone and a Mac could disagree; the web uploads a device's old values
 * once when the daemon has none (`saved: false`), then reads and writes here.
 *
 *   Dictation (`stt_settings`)  provider, model and the Doppler SECRET NAME holding the speech-to-text
 *                               key, and `cleanFillers` (remove um, uh, er, ah and hmm from a
 *                               transcript; a missing value means on). The name is stored, never the
 *                               key: /api/transcribe resolves the value from Doppler per request.
 *   Control Plane name (`coordinator_settings`)  the coordinator's display name. Stored as typed (the
 *                               web trims at display, and blank falls back to "Control Plane").
 */

export const STT_STATE_KEY = 'stt_settings';
export const COORDINATOR_STATE_KEY = 'coordinator_settings';

/** `cleanFillers`: drop um, uh, er, ah and hmm from a transcript. A missing value means ON. */
export interface DictationSettings { provider?: string; model?: string; secretName?: string; cleanFillers?: boolean }
export interface CoordinatorSettings { name?: string }

const MAX_ID = 100;
const MAX_NAME = 60;
const ID_RE = /^[\w.:/-]+$/;
const SECRET_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A provider or model id: short, no spaces. '' is allowed only for the secret name (= none chosen). */
function pickId(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t && t.length <= MAX_ID && ID_RE.test(t) ? t : undefined;
}
function pickSecret(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  if (t === '') return '';
  return t.length <= MAX_ID && SECRET_RE.test(t) ? t : undefined;
}

function sanitizeDictation(raw: unknown): DictationSettings {
  if (!raw || typeof raw !== 'object') return {};
  const r = raw as Record<string, unknown>;
  const out: DictationSettings = {};
  const provider = pickId(r.provider); if (provider) out.provider = provider;
  const model = pickId(r.model); if (model) out.model = model;
  const secretName = pickSecret(r.secretName); if (secretName !== undefined) out.secretName = secretName;
  if (typeof r.cleanFillers === 'boolean') out.cleanFillers = r.cleanFillers;
  return out;
}

function sanitizeCoordinator(raw: unknown): CoordinatorSettings {
  if (!raw || typeof raw !== 'object') return {};
  const name = (raw as Record<string, unknown>).name;
  // Control characters out, length capped; inner and trailing spaces kept (the field saves as you type).
  if (typeof name !== 'string') return {};
  return { name: name.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, MAX_NAME) };
}

function readBlob<T>(db: Database.Database, key: string, clean: (raw: unknown) => T): { value: T; saved: boolean } {
  const stored = appState.get(db, key);
  if (stored == null) return { value: clean(null), saved: false };
  try { return { value: clean(JSON.parse(stored)), saved: true }; } catch { return { value: clean(null), saved: true }; }
}

/** Field-wise merge: a valid field in the patch replaces, null clears, absent or invalid keeps. */
function mergeBlob<T extends object>(db: Database.Database, key: string, clean: (raw: unknown) => T, fields: readonly string[], patch: unknown): T {
  const merged = { ...readBlob(db, key, clean).value } as Record<string, unknown>;
  if (patch && typeof patch === 'object') {
    const valid = clean(patch) as unknown as Record<string, unknown>;
    for (const f of fields) {
      const v = (patch as Record<string, unknown>)[f];
      if (v === null) delete merged[f];
      else if (valid[f] !== undefined) merged[f] = valid[f];
    }
  }
  const out = clean(merged);
  appState.set(db, key, JSON.stringify(out));
  return out;
}

export function readDictationSettings(db: Database.Database): DictationSettings & { saved: boolean } {
  const { value, saved } = readBlob(db, STT_STATE_KEY, sanitizeDictation);
  return { ...value, saved };
}

/** Filler cleanup is on unless the stored value is exactly false (nothing stored means on). */
export function fillerCleanupEnabled(db: Database.Database): boolean {
  return readDictationSettings(db).cleanFillers !== false;
}

export function updateDictationSettings(db: Database.Database, patch: unknown): DictationSettings & { saved: true } {
  return { ...mergeBlob(db, STT_STATE_KEY, sanitizeDictation, ['provider', 'model', 'secretName', 'cleanFillers'], patch), saved: true };
}

/**
 * Tool calls in the Pretty views (owner 2026-11-28): Hidden (folded into a summary line) or Shown (every call listed).
 * `default` is the Settings value; a missing value means Hidden. `threads` holds a thread's own choice, keyed
 * by the thread's id ('chat' for Chat). A thread whose choice equals the default stores nothing: the web
 * sends null for it, so the thread follows the default again.
 */
export const TOOL_CALLS_STATE_KEY = 'tool_call_settings';
export type ToolCallsMode = 'hidden' | 'shown';
export interface ToolCallSettings { default?: ToolCallsMode; threads?: Record<string, ToolCallsMode> }
/** The most thread choices kept. The oldest go first (a JSON object keeps its insertion order). */
export const MAX_TOOL_CALL_THREADS = 2000;
const isMode = (v: unknown): v is ToolCallsMode => v === 'hidden' || v === 'shown';
const THREAD_KEY_RE = /^[\w.:-]{1,100}$/;

function sanitizeToolCalls(raw: unknown): ToolCallSettings {
  if (!raw || typeof raw !== 'object') return {};
  const r = raw as Record<string, unknown>;
  const out: ToolCallSettings = {};
  if (isMode(r.default)) out.default = r.default;
  if (r.threads && typeof r.threads === 'object' && !Array.isArray(r.threads)) {
    const entries = Object.entries(r.threads as Record<string, unknown>).filter((e): e is [string, ToolCallsMode] => THREAD_KEY_RE.test(e[0]) && isMode(e[1]));
    if (entries.length) out.threads = Object.fromEntries(entries.slice(-MAX_TOOL_CALL_THREADS));
  }
  return out;
}

export function readToolCallSettings(db: Database.Database): ToolCallSettings & { saved: boolean } {
  const { value, saved } = readBlob(db, TOOL_CALLS_STATE_KEY, sanitizeToolCalls);
  return { ...value, saved };
}

/**
 * `{ default: 'shown' | 'hidden' | null }` sets or clears the default.
 * `{ thread: { id, mode: 'shown' | 'hidden' | null } }` sets or clears one thread's choice. A choice is
 * moved to the end, so the newest are kept when the map is full.
 */
export function updateToolCallSettings(db: Database.Database, patch: unknown): ToolCallSettings & { saved: true } {
  const cur = readBlob(db, TOOL_CALLS_STATE_KEY, sanitizeToolCalls).value;
  const threads: Record<string, ToolCallsMode> = { ...(cur.threads ?? {}) };
  const next: ToolCallSettings = { ...cur, threads };
  if (patch && typeof patch === 'object') {
    const p = patch as Record<string, unknown>;
    if (p.default === null) delete next.default;
    else if (isMode(p.default)) next.default = p.default;
    const t = p.thread as Record<string, unknown> | undefined;
    if (t && typeof t === 'object' && typeof t.id === 'string' && THREAD_KEY_RE.test(t.id)) {
      delete threads[t.id];
      if (isMode(t.mode)) threads[t.id] = t.mode;
    }
  }
  const out = sanitizeToolCalls(next);
  appState.set(db, TOOL_CALLS_STATE_KEY, JSON.stringify(out));
  return { ...out, saved: true };
}

export function readCoordinatorSettings(db: Database.Database): CoordinatorSettings & { saved: boolean } {
  const { value, saved } = readBlob(db, COORDINATOR_STATE_KEY, sanitizeCoordinator);
  return { ...value, saved };
}

export function updateCoordinatorSettings(db: Database.Database, patch: unknown): CoordinatorSettings & { saved: true } {
  return { ...mergeBlob(db, COORDINATOR_STATE_KEY, sanitizeCoordinator, ['name'], patch), saved: true };
}
