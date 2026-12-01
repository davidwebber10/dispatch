// The Codex models the installed Codex CLI offers, for the model menus (New Thread, Settings, the Pretty switcher).
//
// Source: the CLI's own model cache, `<CODEX_HOME>/models_cache.json`, which every codex-cli run (TUI, exec and
// app-server) rewrites after it fetches the account's model list. Checked on codex-cli 0.172.0: an object with
// `fetched_at`, `etag`, `client_version`, `identity` and `models`; each model has `slug`, `display_name`,
// `visibility` ("list" for the picker, "hide" for internal ones), `priority`, `default_reasoning_level` and
// `supported_reasoning_levels: [{ effort }]`. The app-server's `model/list` is the supported API for the same list,
// but it needs a running app-server, which runs only while a Pretty Codex thread does; reading the file costs no
// process. The file is internal to Codex, so every field is checked, and any other shape falls back to the
// built-in list (catalog.ts), so the menu never breaks.
//
// `<CODEX_HOME>/config.toml`'s top-level `model` is the model "Default" runs, shown beside it in the menu.
//
// The list is read again only when the file changes (its mtime and size), so a menu that opens often costs a stat.

import fs from 'node:fs';
import path from 'node:path';
import { codexHome } from '../platform/codex-home.js';
import { HARNESSES, modelLabel } from './catalog.js';
import { hostedCodexDefaultModel } from '../structured/codex-fast.js';

export interface CodexModel {
  model: string;
  label: string;
  /** The efforts the model takes, from the cache; empty when it names none. */
  efforts: string[];
  /** The effort the model runs at when none is sent, or null when the cache names none it takes. */
  defaultEffort: string | null;
}

export interface CodexModelList {
  /** The models to offer, in the CLI's own order. Never empty: the built-in list when the cache cannot be used. */
  models: CodexModel[];
  /** Where the list came from. */
  source: 'cache' | 'builtin';
  /** The model "Default" runs (config.toml's top-level `model`), or null when the config names none. */
  defaultModel: string | null;
}

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._:\-/]{0,99}$/;

/**
 * A readable label from the cache's `display_name`. Codex spells some with a hyphen before the name
 * ("GPT-6.2-Astra") and some with a space ("GPT-6.1 Terra"); the menu shows them one way ("GPT-6.2 Astra").
 */
export function codexDisplayLabel(displayName: unknown, slug: string): string {
  if (typeof displayName !== 'string' || !displayName.trim()) return modelLabel(slug);
  const name = displayName.trim().slice(0, 80);
  const m = /^([A-Za-z]+-\d+(?:\.\d+)*)-([A-Za-z].*)$/.exec(name);
  return m ? `${m[1]} ${m[2].replace(/-/g, ' ')}` : name;
}

/**
 * The models a parsed `models_cache.json` offers: only `visibility: "list"`, in the file's order, each slug once.
 * null when the value is not the known shape or lists no model, so the caller falls back.
 */
export function parseCodexModelsCache(json: unknown): CodexModel[] | null {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const list = (json as { models?: unknown }).models;
  if (!Array.isArray(list)) return null;
  const out: CodexModel[] = [];
  const seen = new Set<string>();
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const e = m as Record<string, unknown>;
    if (e.visibility !== 'list') continue;
    if (typeof e.slug !== 'string' || !SLUG.test(e.slug) || seen.has(e.slug)) continue;
    seen.add(e.slug);
    const efforts = Array.isArray(e.supported_reasoning_levels)
      ? [...new Set(e.supported_reasoning_levels
        .map((l) => (l && typeof l === 'object' ? (l as { effort?: unknown }).effort : undefined))
        .filter((x): x is string => typeof x === 'string' && /^[a-z]{1,20}$/.test(x)))]
      : [];
    const d = e.default_reasoning_level;
    out.push({
      model: e.slug,
      label: codexDisplayLabel(e.display_name, e.slug),
      efforts,
      defaultEffort: typeof d === 'string' && efforts.includes(d) ? d : null,
    });
  }
  return out.length ? out : null;
}

/**
 * The top-level `model` of a Codex `config.toml`, or null. Only the lines before the first table header count
 * (`model` under `[profiles.x]` is a profile's, not the default). A basic or literal string, or a bare word.
 * A line reader, not a TOML parser: a multi-line value before `model`, a quoted key, a `profile` or a project's own
 * config can make it miss or misname the model. It only names "Default" in the menu; the CLI decides what runs.
 */
export function parseCodexConfigModel(toml: string): string | null {
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) return null;
    const m = /^model\s*=\s*(?:"([^"\\]*)"|'([^']*)'|([A-Za-z0-9._:\-/]+))\s*(?:#.*)?$/.exec(line);
    if (m) {
      const v = (m[1] ?? m[2] ?? m[3] ?? '').trim();
      return v && SLUG.test(v) ? v : null;
    }
  }
  return null;
}

/** The built-in Codex list (catalog.ts), with the efforts unknown: codex-efforts.ts answers for those. */
export function builtinCodexModels(): CodexModel[] {
  const codex = HARNESSES.find((h) => h.id === 'codex');
  return (codex?.models ?? [])
    .filter((m): m is { label: string; model: string } => !!m.model)
    .map((m) => ({ model: m.model, label: m.label, efforts: [], defaultEffort: null }));
}

interface FileStamp { key: string; value: unknown }

/** Reads a file again only when its mtime or size changed; a missing or unreadable file reads as null. */
class StampedFile<T> {
  private last: FileStamp | null = null;
  constructor(private readonly parse: (text: string) => T | null) {}
  read(file: string): T | null {
    let key: string;
    try {
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > 4 * 1024 * 1024) return null;
      key = `${file}|${st.mtimeMs}|${st.size}`;
    } catch { return null; }
    if (this.last?.key === key) return this.last.value as T | null;
    let value: T | null = null;
    try { value = this.parse(fs.readFileSync(file, 'utf8')); } catch { value = null; }
    this.last = { key, value };
    return value;
  }
}

/** The installed Codex's model list, read from `home` (default: the CLI login's CODEX_HOME). */
export class CodexModelSource {
  private cache = new StampedFile<CodexModel[]>((t) => parseCodexModelsCache(JSON.parse(t)));
  private config = new StampedFile<string>((t) => parseCodexConfigModel(t));
  constructor(private readonly home: () => string = () => codexHome()) {}

  list(): CodexModelList {
    const dir = this.home();
    const cached = dir ? this.cache.read(path.join(dir, 'models_cache.json')) : null;
    const defaultModel = dir ? this.config.read(path.join(dir, 'config.toml')) : null;
    return cached
      ? { models: cached, source: 'cache', defaultModel }
      : { models: builtinCodexModels(), source: 'builtin', defaultModel };
  }

  /** The efforts each cached model takes (models whose cache entry names none are left out). */
  efforts(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const m of this.list().models) if (m.efforts.length) out[m.model] = m.efforts;
    return out;
  }

  /** The effort each cached model runs at by default. */
  defaultEfforts(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const m of this.list().models) if (m.defaultEffort) out[m.model] = m.defaultEffort;
    return out;
  }
}

/** The daemon's one reader. */
export const codexModelSource = new CodexModelSource();

/** What the menus get: the label "Default" shows, and the concrete models. */
export function codexMenuPayload(src: CodexModelSource = codexModelSource, env: NodeJS.ProcessEnv = process.env): {
  codexModels: { label: string; model: string }[];
  codexDefaultModel: { model: string; label: string } | null;
} {
  const l = src.list();
  // A hosted box runs its own default for a thread with no model (thread-spawner), not the config's.
  const runs = hostedCodexDefaultModel(env) ?? l.defaultModel;
  const def = runs ? { model: runs, label: l.models.find((m) => m.model === runs)?.label ?? modelLabel(runs) } : null;
  return { codexModels: l.models.map((m) => ({ label: m.label, model: m.model })), codexDefaultModel: def };
}
