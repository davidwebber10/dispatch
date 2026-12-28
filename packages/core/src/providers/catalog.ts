import type { AgentType } from './agent-types.js';

export interface Harness {
  /** The picker's own id. */
  id: 'claude' | 'codex' | 'grok' | 'opencode' | 'antigravity' | 'terminal';
  label: string;
  /** The wire `type` sent to POST /terminals. */
  type: AgentType | 'shell';
  /** Which detected CLI backs it, or null for the plain shell (always available). */
  provider: 'claude' | 'codex' | 'grok' | 'opencode' | 'agy' | null;
  /**
   * The modes this harness can run, in display order. `cli` is the raw terminal (PTY),
   * `pretty` the structured chat transport. Grok is pretty-only: its TUI never rendered
   * well in Dispatch (mobile paging, alt-screen churn), so the PTY option is gone for new
   * Grok threads — existing PTY threads keep working.
   */
  modes: ReadonlyArray<'cli' | 'pretty'>;
  /**
   * The mode a NEW thread starts on when the user saved no per-harness preference.
   * Claude defaults to `pretty`: the CLI (PTY) view can only ever show what the TUI
   * leaves in a bounded byte replay — respawns reduce history to a resume stub and a
   * width change rewraps it into noise — so long turns are only reliably readable on
   * the structured chat. Absent ⇒ the first listed mode.
   */
  defaultMode?: 'cli' | 'pretty';
  /** Models offered for it. `null` means "let the CLI choose". */
  models: { label: string; model: string | null }[];
  /** What the harness can do. The daemon and the web read these flags, never the harness name. */
  features: HarnessFeatures;
}

/**
 * What a harness can do (AGENTS.md, "Harness-neutral features"). The daemon and the web read these
 * flags; neither tests a harness name for them. A new harness fills in its own row and gets every
 * feature it supports with no view changes. The static facts live here, in code both sides import;
 * what depends on the running daemon (an env switch that turns Pretty off) is `harnessCapabilities()`.
 */
export interface HarnessFeatures {
  /** The CLI can fork a session (the provider's `buildBranchCommand`; a test keeps the two equal). */
  branch: boolean;
  /** A session on disk can be resumed from the New Thread list (the thread takes an external id). */
  resume: boolean;
  /** A turn a restart cut continues by itself. Without it, the chat shows the "interrupted — Continue" card. */
  resumesTurn: boolean;
  /** A durable transcript the REST history can page (older messages on scroll-up). */
  pageableHistory: boolean;
  /** The share tool gate exists, so a share can be Interact (and allow images on Pretty). */
  shareInteract: boolean;
  /** Its structured manager enforces the coordinator tool policy, so it may run as a coordinator. */
  coordinator: boolean;
  /** Several saved sign-ins (Settings → Accounts): the account picker and "Switch account…". */
  accounts: boolean;
  /** A switch to another account resumes the same session. Off: the thread restarts with a fresh one
   *  (Codex: each account has its own CODEX_HOME, so the session's rollout is not there). */
  accountSwitchResumes: boolean;
  /**
   * Every Pretty thread runs in one shared process: no per-thread environment reaches it, so no
   * per-thread Doppler token and only the machine's own login (no saved account).
   */
  sharedPrettyProcess: boolean;
  /** How the CLI signs in: its own login, an API key the daemon injects, or not at all (the shell). */
  signIn: 'login' | 'api-key' | 'none';
  /** The daemon reads the account's usage limits for it (GET /api/usage-limits). */
  usageLimits: boolean;
  /** Automations (scheduled agents) can run on it (agents/run-stream.ts parses its output). */
  automations: boolean;
  /**
   * Where its model list comes from. `catalog`: the `models` above. `curated`: a list the person keeps in
   * Settings → Agents (the daemon sends it), with no "let the CLI choose" (OpenCode). `cli`: what the
   * installed CLI offers (the daemon reads it), with a "Default (x)" row when the CLI names one; `models`
   * when none came (Codex, Antigravity).
   */
  models: 'catalog' | 'curated' | 'cli';
  /** The effort control: one fixed list (`EFFORT_LEVELS`), a list per model (the daemon asks the CLI), or none. */
  effort: 'fixed' | 'per-model' | 'none';
  /** The thread can compact its context on request (/compact). */
  compact: boolean;
  /**
   * The CLI has an auto permission mode of its own (a risk judgement per action). It is then the default of every
   * thread on this harness (os/approvals.ts approvalsForThread), and Settings → Agents offers the choice.
   */
  autoMode: boolean;
  /** An unknown /command reaches the CLI as text. Off: the CLI only passes it to the model, so the menu warns first. */
  slashPassthrough: boolean;
}

/** The features of no harness: the plain shell, and an unknown type. */
export const NO_FEATURES: HarnessFeatures = {
  branch: false, resume: false, resumesTurn: false, pageableHistory: false, shareInteract: false, coordinator: false,
  accounts: false, accountSwitchResumes: false, sharedPrettyProcess: false, signIn: 'none', usageLimits: false, automations: false,
  models: 'catalog', effort: 'none', compact: false, autoMode: false, slashPassthrough: false,
};

/** The features of a thread type (`claude-code`, `codex`, …). An unknown type, the shell and no type have none. */
export function harnessFeatures(type: string | null | undefined): HarnessFeatures {
  return (type && HARNESSES.find((h) => h.type === type)?.features) || NO_FEATURES;
}

/** The mode a new thread of this harness starts on absent a saved preference. */
export function defaultModeFor(h: Harness): 'cli' | 'pretty' {
  return h.defaultMode ?? h.modes[0];
}

export const HARNESSES: Harness[] = [
  {
    id: 'claude', label: 'Claude Code', type: 'claude-code', provider: 'claude', modes: ['cli', 'pretty'], defaultMode: 'pretty',
    features: { ...NO_FEATURES, branch: true, resume: true, resumesTurn: true, pageableHistory: true, shareInteract: true, coordinator: true, accounts: true, accountSwitchResumes: true, signIn: 'login', usageLimits: true, automations: true, effort: 'fixed', compact: true, autoMode: true, slashPassthrough: true },
    models: [
      { label: 'Default', model: null },
      { label: 'Fable', model: 'fable' },
      { label: 'Opus', model: 'opus' },
      { label: 'Sonnet', model: 'sonnet' },
      { label: 'Haiku', model: 'haiku' },
    ],
  },
  {
    id: 'codex', label: 'Codex', type: 'codex', provider: 'codex', modes: ['cli', 'pretty'],
    features: { ...NO_FEATURES, branch: true, resume: true, resumesTurn: true, pageableHistory: true, coordinator: true, accounts: true, sharedPrettyProcess: true, signIn: 'login', usageLimits: true, automations: true, models: 'cli', effort: 'per-model', compact: true },
    models: [
      { label: 'Default', model: null },
      // The fallback for when the installed CLI's own list cannot be read (providers/codex-models.ts). In the CLI's
      // order (codex-cli 0.175, 2026-12-09; providers/codex-efforts.ts has their efforts).
      { label: 'GPT-6.2 Sol', model: 'gpt-6.2-sol' },
      { label: 'GPT-6.2 Astra', model: 'gpt-6.2-astra' },
      { label: 'GPT-6.1 Terra', model: 'gpt-6.1-terra' },
      { label: 'GPT-6.1 Sol', model: 'gpt-6.1-sol' },
      { label: 'GPT-6 Astra', model: 'gpt-6-astra' },
      { label: 'GPT-6 Luna', model: 'gpt-6-luna' },
    ],
  },
  {
    // Pretty-ONLY since the ACP transport landed (grok agent stdio → GrokStructuredSessionManager).
    id: 'grok', label: 'Grok', type: 'grok', provider: 'grok', modes: ['pretty'],
    features: { ...NO_FEATURES, branch: true, accounts: true, accountSwitchResumes: true, signIn: 'login', slashPassthrough: true },
    models: [
      { label: 'Default', model: null },
      { label: 'Grok 4.5', model: 'grok-4.5' },
    ],
  },
  {
    // Pretty-ONLY, like Grok, and the only harness with no bundled model: it runs
    // models through OpenRouter (`opencode acp`, same ACP transport as Grok) under
    // the user's OpenCode/OpenRouter credential. Its model list is NOT here: it is a
    // per-user setting (Settings → Agents → OpenCode) seeded from the daemon's
    // curated defaults, and arrives as `opencodeModels` on GET /api/settings/harnesses.
    id: 'opencode', label: 'OpenCode', type: 'opencode', provider: 'opencode', modes: ['pretty'],
    features: { ...NO_FEATURES, signIn: 'api-key', models: 'curated', slashPassthrough: true },
    models: [],
  },
  {
    // Google Antigravity CLI (`agy`), pretty-only through its headless stream (providers/antigravity.ts).
    // Live list comes from `agy models` (providers/agy-models.ts, `features.models: 'cli'`); the list
    // below is the built-in fallback when `agy` is unavailable or not yet signed in.
    id: 'antigravity', label: 'Antigravity', type: 'antigravity', provider: 'agy', modes: ['pretty'],
    features: { ...NO_FEATURES, accounts: true, signIn: 'login', usageLimits: true, models: 'cli', slashPassthrough: true },
    models: [
      { label: 'Default', model: null },
      { label: 'Gemini 4 Neon (High)', model: 'gemini-4-neon-high' },
      { label: 'Gemini 4 Neon (XHigh)', model: 'gemini-4-neon-xhigh' },
      { label: 'Gemini 4 Neon (Medium)', model: 'gemini-4-neon-medium' },
      { label: 'Gemini 4 Neon (Low)', model: 'gemini-4-neon-low' },
      { label: 'Gemini 4 Hydrogen (High)', model: 'gemini-4-hydrogen-high' },
      { label: 'Gemini 4 Hydrogen (XHigh)', model: 'gemini-4-hydrogen-xhigh' },
      { label: 'Gemini 4 Hydrogen (Medium)', model: 'gemini-4-hydrogen-medium' },
      { label: 'Gemini 4 Hydrogen (Low)', model: 'gemini-4-hydrogen-low' },
      { label: 'Gemini 3.8 Flash (High)', model: 'gemini-3.8-flash-high' },
      { label: 'Gemini 3.8 Flash (Medium)', model: 'gemini-3.8-flash-medium' },
      { label: 'Gemini 3.8 Flash (Low)', model: 'gemini-3.8-flash-low' },
    ],
  },
  { id: 'terminal', label: 'Terminal', type: 'shell', provider: null, modes: ['cli'], models: [], features: NO_FEATURES },
];

/**
 * The plain name of a harness for a person to read ("Codex", "Claude Code"), from a thread's type or a
 * project's provider (both are the catalog `type`). An unknown type reads as itself. One table, so no
 * view spells a harness name on its own.
 */
export function harnessLabel(type: string): string {
  return HARNESSES.find((h) => h.type === type)?.label ?? type;
}

/**
 * The plain name of a model id, for a message a person reads: the catalog label when the id is listed
 * ("GPT-6.1 Terra"), else a GPT id spelled the same way (gpt-6.2-sol → "GPT-6.2 Sol"), else the id.
 */
export function modelLabel(model: string): string {
  for (const h of HARNESSES) {
    const hit = h.models.find((m) => m.model === model);
    if (hit) return hit.label;
  }
  const gpt = /^gpt-([\d.]+)(?:-(.+))?$/.exec(model);
  if (gpt) return `GPT-${gpt[1]}${gpt[2] ? ` ${gpt[2].split('-').map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ')}` : ''}`;
  return model;
}

/** What a person reads when the account's provider refuses a model: plain, with what to do next. */
export function refusedModelMessage(model: string): string {
  return `This account cannot use ${modelLabel(model)}. Pick another model.`;
}
