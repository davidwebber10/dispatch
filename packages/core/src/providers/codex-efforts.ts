// Which reasoning efforts a Codex model takes. They differ by model: live-checked on codex-cli
// (`model/list`, 2026-11-06), every model has low to max, and the Sol, Terra and Astra models also
// have ultra; the Luna models stop at max. The running app-server's own `model/list` is the source of
// truth (CodexStructuredSessionManager.loadModelEfforts); this table is only the fallback for when no
// app-server is running, or it does not list the model. Pure, so the web uses it too.

/** What every Codex model takes. Used when the model is not known. */
export const CODEX_COMMON_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];
/** Every effort any Codex model takes. */
export const CODEX_ALL_EFFORTS: readonly string[] = [...CODEX_COMMON_EFFORTS, 'ultra'];

const WITH_ULTRA = new Set(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-5.6-sol', 'gpt-5.6-terra']);

/** The efforts `model` takes: the app-server's list when it gave one, else the table, else the common set. */
export function codexEffortsFor(model: string | null | undefined, live?: Record<string, readonly string[]> | null): readonly string[] {
  if (!model) return CODEX_COMMON_EFFORTS;
  // Own keys only: a model id such as "constructor" must not find a function on the prototype.
  const l = live && Object.hasOwn(live, model) ? live[model] : undefined;
  if (Array.isArray(l) && l.length) return l;
  return WITH_ULTRA.has(model) ? CODEX_ALL_EFFORTS : CODEX_COMMON_EFFORTS;
}

// What a model runs at when no effort is sent (its `defaultReasoningEffort` in `model/list`, live-checked
// 2026-11-06). Needed because a thread keeps the effort of its last turn when the model changes (checked on
// codex-cli 0.166: astra at ultra, then Luna with no effort, ran at ultra), so a switch that drops the old
// effort must send the new model's own.
const DEFAULTS: Record<string, string> = {
  'gpt-6.2-sol': 'low', 'gpt-6.2-astra': 'low',
  'gpt-6.1-sol': 'low', 'gpt-6-astra': 'medium', 'gpt-6.1-terra': 'low', 'gpt-6-sol': 'medium',
  'gpt-6-luna': 'medium', 'gpt-5.6-sol': 'low', 'gpt-5.6-terra': 'medium', 'gpt-5.6-luna': 'medium',
};

/** The effort `model` runs at by default: the app-server's own answer, else the table, else medium (every model takes it). */
export function codexDefaultEffortFor(model: string | null | undefined, live?: Record<string, string> | null): string {
  if (model && live && Object.hasOwn(live, model) && typeof live[model] === 'string' && live[model]) return live[model];
  return (model && Object.hasOwn(DEFAULTS, model) && DEFAULTS[model]) || 'medium';
}
