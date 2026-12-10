import { createHash } from 'node:crypto';
import { toolNameOf, type Measurement, type Tokens } from '../db/telemetry.js';
import { usageFromFrame } from './frames.js';

const zero: Tokens = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };

/** All adapters feed this envelope. No database or lifecycle side effects here. */
export function measurementsFromFrame(frame: unknown): Measurement[] {
  if (!frame || typeof frame !== 'object') return [];
  const f = frame as any;
  if (f.telemetry?.displayOnly) return [];
  const counter = f.telemetry?.counter;
  const usage = counter ? usageFromFrame({ ...f, subtype: 'usage' }) : usageFromFrame(f);
  const sessionId = typeof f.session_id === 'string' ? f.session_id : f.telemetry?.sessionId;
  const eventId = f.message?.id ?? f.telemetry?.eventId ?? f.uuid;
  const out: Measurement[] = [];
  if (usage) out.push({
    ...usage, source: 'structured', sessionId, eventId,
    ...(counter ? { counter } : {}),
    coverage: f.telemetry?.coverage ?? (eventId || counter ? 'reported' : 'partial'),
  });
  for (const block of Array.isArray(f.message?.content) ? f.message.content : []) {
    if (block?.type !== 'tool_use') continue;
    // The NAME of the tool only (an MCP tool as `mcp__server__tool`): never its input. A Grok or
    // OpenCode block can hold the ACP title in `name` (a command line, a sentence with a path):
    // `toolNameOf` keeps a name and drops free text. The call is counted in both cases.
    const toolName = toolNameOf(block.name);
    out.push({ ...zero, model: f.message?.model ?? '', source: 'structured', sessionId,
      eventId: block.id ?? eventId, kind: 'tool', toolCalls: 1, ...(toolName ? { toolName } : {}) });
  }
  return out;
}

/** Codex exec reports a per-turn aggregate; it is not the app-server cumulative gauge. */
export function codexRunnerFrame(frame: unknown): unknown {
  const f = frame as any;
  if (f?.type !== 'turn.completed' || !f.usage) return frame;
  const u = f.usage;
  return { type: 'assistant', message: { model: f.model, content: [], usage: {
    input_tokens: Math.max(0, (u.input_tokens ?? 0) - (u.cached_input_tokens ?? 0)),
    cache_read_input_tokens: u.cached_input_tokens ?? 0, output_tokens: u.output_tokens ?? 0,
  } }, telemetry: { eventId: f.turn_id, coverage: 'partial' } };
}

/**
 * The end of a Claude Code compaction that worked. The CLI sends a system status pair
 * (structured/manager.ts compact()): `{status:"compacting"}` while it runs, then
 * `{status:null, compact_result:"success"}`. Only the second frame is a compaction: the first
 * is its start, a cleared status with no result is no compaction, and a failed one compacted
 * nothing. The fact holds no tokens and no text. The event id is the uuid of the frame, so the
 * same frame seen again is the same fact; a frame with no uuid cannot be recognized again.
 */
export function claudeCompaction(frame: unknown): Measurement | null {
  const f = frame as any;
  if (!f || typeof f !== 'object' || f.type !== 'system' || f.subtype !== 'status' || f.compact_result !== 'success') return null;
  return { ...zero, model: '', source: 'structured', sessionId: typeof f.session_id === 'string' ? f.session_id : undefined,
    kind: 'compaction', coverage: 'reported', ...(typeof f.uuid === 'string' && f.uuid ? { eventId: `compaction:${f.uuid}` } : {}) };
}

/**
 * Claude's streaming result frame, per model and with subagents included.
 *
 * Assistant output_tokens is a placeholder, so usage comes from the result frame and
 * assistant frames are kept only for tool counts.
 *
 * `modelUsage` and `total_cost_usd` are CUMULATIVE, and after `claude --resume` (and
 * after a fork) they hold the WHOLE SESSION LIFETIME, not the life of this process.
 * One 21-second turn of a resumed thread was booked as 28,095,889 output tokens and
 * $4,734.37 because the first result of a process was taken as a delta.
 *
 * Claude Code 2.1.x also sends `model_usage_since_last_result`: the true per-turn
 * figure per model. It stays small right after a restart (9,080 and 1,693 output
 * tokens while the cumulative figure was above 25 million). That field is the source
 * when it is present. An older CLI has only the cumulative counters: then the first
 * result of a RESUMED process (`telemetry.firstResult`, set by the manager) only sets
 * the baselines, and the per-turn `usage` (main agent only, no model split) is booked
 * as partial. A new conversation starts at zero, so its first result is a true figure.
 * https://code.claude.com/docs/en/agent-sdk/cost-tracking#track-costs-in-streaming-input-mode
 */
export function claudeMeasurements(frame: unknown): Measurement[] {
  const f = frame as any;
  const compaction = claudeCompaction(frame);
  if (compaction) return [compaction];
  const scope = f?.telemetry?.counterScope;
  if (!scope) return measurementsFromFrame(frame);
  if (f.type !== 'result') return measurementsFromFrame(frame).filter(m => m.kind === 'tool');
  const sessionId = f.session_id;
  const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  const tokens = (u: any): Tokens => ({ input: count(u.inputTokens), output: count(u.outputTokens),
    cacheRead: count(u.cacheReadInputTokens), cacheCreate: count(u.cacheCreationInputTokens) });
  const out: Measurement[] = [];
  /** The cumulative counters of the frame. `baselineOnly`: keep the checkpoint, book nothing. */
  const counters = (baselineOnly: boolean): Measurement[] => {
    const list: Measurement[] = [];
    for (const [model, raw] of Object.entries(f.modelUsage ?? {})) {
      const u = raw as any;
      if (!u || typeof u !== 'object') continue;
      const totals = tokens(u);
      list.push({ ...totals, model, sessionId, source: 'structured', coverage: 'reported',
        counter: { key: `claude:${scope}:${model}`, totals, initialIsDelta: true, final: true, ...(baselineOnly ? { baselineOnly } : {}) } });
    }
    return list;
  };
  const costCounter = (baselineOnly: boolean): Measurement[] =>
    typeof f.total_cost_usd === 'number' && Number.isFinite(f.total_cost_usd) && f.total_cost_usd >= 0
      ? [{ ...zero, model: '', sessionId, source: 'structured', kind: 'cost', reportedCostUsd: f.total_cost_usd,
        counter: { key: `claude:${scope}:cost`, totals: { ...zero, input: f.total_cost_usd }, unit: 'usd', initialIsDelta: true, final: true, ...(baselineOnly ? { baselineOnly } : {}) } }]
      : [];

  const since = f.model_usage_since_last_result;
  if (since && typeof since === 'object' && !Array.isArray(since)) {
    // A replay of one result must give the same ids. Without a uuid, the cumulative
    // figures of the frame identify it inside its process.
    const id = typeof f.uuid === 'string' && f.uuid ? f.uuid
      : `${scope}:${createHash('sha1').update(JSON.stringify([f.total_cost_usd ?? null, f.num_turns ?? null, f.modelUsage ?? since])).digest('hex').slice(0, 16)}`;
    for (const [model, raw] of Object.entries(since)) {
      const u = raw as any;
      if (!u || typeof u !== 'object') continue;
      const t = tokens(u);
      const cost = typeof u.costUSD === 'number' && Number.isFinite(u.costUSD) && u.costUSD >= 0 ? u.costUSD : null;
      if (!t.input && !t.output && !t.cacheRead && !t.cacheCreate && !cost) continue;
      out.push({ ...t, model, sessionId, source: 'structured', coverage: 'reported',
        eventId: `claude-result:${id}:${model}`, ...(cost !== null ? { reportedCostUsd: cost } : {}) });
    }
    // The cumulative counters book nothing here, but their checkpoints stay current: a later
    // result of this process that lacks the delta field (an error result) then books the
    // difference from this one, not the lifetime. They come first, so the last measurement
    // names a model of this turn (the recorder takes the last model).
    return [...counters(true), ...costCounter(true), ...out];
  }

  const baselineOnly = f.telemetry?.firstResult === true;
  out.push(...counters(baselineOnly));
  // The turn total excludes subagents and has no trustworthy per-model attribution;
  // expose that loss as partial. It is the only usage of a baseline result, and of a
  // CLI that omits modelUsage.
  if ((baselineOnly || !out.length) && f.usage && Object.values(f.usage).some(v => typeof v === 'number')) {
    const usage = usageFromFrame({ message: { usage: f.usage } });
    if (usage) out.push({ ...usage, sessionId, source: 'structured', eventId: f.uuid, coverage: 'partial' });
  }
  out.push(...costCounter(baselineOnly));
  return out;
}
