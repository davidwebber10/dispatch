/**
 * Per-model list prices, in dollars per million tokens.
 *
 * These produce a NOTIONAL figure: on a subscription plan no dollars change hands,
 * so every surface that shows this number must label it "equivalent API value",
 * never "cost" or "spend".
 *
 * ## Where these numbers come from
 *
 * Input and output rates are the published Anthropic list prices, taken from the
 * bundled `claude-api` skill's model table (cached 2026-06-24) — the repo's
 * designated source for model ids and pricing. Cache rates are derived from the
 * published multipliers in the same source: a cache READ costs 0.1x the input
 * rate, and a 5-minute cache WRITE costs 1.25x the input rate.
 *
 * That arithmetic is independently confirmed by this repo's own fixture. In
 * `tests/fixtures/claude-stream.jsonl` a real `claude-opus-4-8[1m]` run reports
 * `costUSD: 0.2555315` for 12865 input / 877 output / 62823 cache-read / 13787
 * cache-create tokens. At $5 / $25 / $0.5 (0.1x) and a 1-hour cache write of $10
 * (2x) that is 0.064325 + 0.021925 + 0.0314115 + 0.13787 = 0.2555315 exactly.
 *
 * ## The current models: verified against the CLI (2026-11-28)
 *
 * `claude-opus-5-5`, `claude-fable-5-2` and `claude-sonnet-5-5` have their own entries
 * with explicit cache rates. An exact solve on 423 real per-model `costUSD` values from
 * Claude Code result frames (`costBasis: "list"`) gives these rates per million tokens,
 * with a maximum error of $0.00000:
 *
 *   | model             | input | output | cache read | cache write 5m | cache write 1h |
 *   | claude-opus-5-5   |   4   |   20   |    0.2     |       5        |       8        |
 *   | claude-fable-5-2  |   8   |   40   |    0.2     |      10        |      16        |
 *   | claude-sonnet-5-5 |   2   |   10   |    0.1     |       2.5      |       4        |
 *
 * One of those frames: claude-opus-5-5, 170 input / 49,709 output / 12,456,265 cache
 * read / 172,761 cache write (1h) was `costUSD: 4.868201`, and
 * 0.00068 + 0.99418 + 2.491253 + 1.382088 = 4.868201 exactly.
 *
 * Before these entries the three models matched their family prefix (Fable 10/50, Opus
 * 5/25, Sonnet 3/15, cache read at 0.1x input), which is 1.7x to 2.0x too high. Note
 * that the cache read rate of these models is NOT 0.1x the input rate. The other
 * entries of the table are not verified in the same way and keep their rates.
 *
 * ## The one known under-count
 *
 * `usage_turns.cache_create_tokens` sums `cache_creation_input_tokens`, which
 * merges 5-minute and 1-hour cache writes; a flat table can carry only one rate.
 * We use the 5-minute rate (1.25x), so a thread that writes 1-hour cache entries
 * (2x — what the fixture above shows Claude Code doing) is UNDER-valued here.
 * Understating a notional figure is the safe direction: this tile must never
 * claim a larger number than the tokens could actually have been worth.
 *
 * ## Matching
 *
 * An id is matched EXACTLY first, then by the LONGEST matching prefix. Both halves
 * matter:
 *   - Exact-first is what lets `claude-opus-4-8[1m]` carry its own entry without
 *     the plain `claude-opus-4-8` prefix shadowing it.
 *   - Longest-prefix (rather than first-match) means adding a more specific entry
 *     can never be defeated by table order.
 * A dated id (`claude-haiku-4-5-20251001`) still resolves to its family by prefix.
 *
 * An unknown model returns null rather than 0 — "we do not know" and "it was free"
 * are different facts and the UI shows them differently (the `partial` badge).
 */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  /** The 5-minute cache write rate. Every merged cache write is valued at this rate (see above). */
  cacheCreate: number;
  /** The 1-hour cache write rate, where it is verified. Evidence only: no total uses it. */
  cacheCreate1h?: number;
}

/** Build the two cache rates from the input rate, so they can never drift apart. */
const price = (input: number, output: number): ModelPrice => ({
  input,
  output,
  cacheRead: input * 0.1,
  cacheCreate: input * 1.25,
});

const FABLE = price(10, 50);
const OPUS = price(5, 25);
const SONNET = price(3, 15);
const HAIKU = price(1, 5);
// Verified against real CLI `costUSD` values (see the header). The cache rates are explicit.
const OPUS_5_5: ModelPrice = { input: 4, output: 20, cacheRead: 0.2, cacheCreate: 5, cacheCreate1h: 8 };
const FABLE_5_2: ModelPrice = { input: 8, output: 40, cacheRead: 0.2, cacheCreate: 10, cacheCreate1h: 16 };
const SONNET_5_5: ModelPrice = { input: 2, output: 10, cacheRead: 0.1, cacheCreate: 2.5, cacheCreate1h: 4 };
/**
 * claude-sonnet-5 and claude-fable-5-1 (owner decision AN-13, 2026-11-29: correct in Analytics only).
 *
 * Source: Anthropic's pricing page, https://platform.claude.com/docs/en/about-claude/pricing
 * (read 2026-11-28).
 *   - "Claude Sonnet 5": $2 base input, $2.50 and $4 cache writes, $0.20 cache hits, $10 output.
 *     The page says the $2/$10 launch price is now the standard price. This row had the
 *     claude-sonnet-4-6 rates ($3/$15).
 *   - "Claude Fable 5.1": $10 input, $12.50 and $20 cache writes, $50 output, and cache hits at
 *     0.025x the input price: $0.25. This id fell to the `claude-fable-5` prefix, whose cache hit
 *     is $1.00 (correct for Claude Fable 5, four times too high for 5.1). Cache reads are most of
 *     the tokens of a thread, so this was most of the error of an estimate.
 * Not verified against CLI dollars: no real `model_usage_since_last_result` row names these models.
 */
const SONNET_5: ModelPrice = { input: 2, output: 10, cacheRead: 0.2, cacheCreate: 2.5, cacheCreate1h: 4 };
const FABLE_5_1: ModelPrice = { input: 10, output: 50, cacheRead: 0.25, cacheCreate: 12.5, cacheCreate1h: 20 };
/**
 * claude-haiku-5-5 (owner decision AN-11, 2026-11-28).
 *
 * Until now this id fell to the `claude-haiku-5` prefix and carried the rates of claude-haiku-4-5
 * ($1 input, $5 output): ten times too high.
 *
 * Source: Anthropic's pricing page, https://platform.claude.com/docs/en/about-claude/pricing
 * (read 2026-11-28), row "Claude Haiku 5.5 (for prompts up to 100,000 tokens)": $0.10 base input,
 * $0.125 5-minute cache write, $0.20 1-hour cache write, $0.01 cache hit, $0.50 output, per
 * million tokens. The same page lists Claude Haiku 4.5 at $1 / $1.25 / $2 / $0.10 / $5.
 *
 * Confirmed against 19 real `model_usage_since_last_result` rows of Claude Code 2.1.332: the 17
 * rows with no cache tokens are exact at 0.10 / 0.50 plus $0.01 for each web search (26,130 input
 * + 3,089 output + 1 search = $0.0141575), and a row with cache tokens is exact at $0.01 read and
 * $0.125 write (4 input + 1,530 output + 4,767 read + 22,955 write = $0.003682445).
 *
 * NOT applied: the row "for prompts over 100,000 tokens" ($0.50 input, $0.625 and $1 cache write,
 * $0.05 cache hit, $2.50 output). The page prices each REQUEST on its own prompt length (all
 * input tokens, cache reads and writes included). A Pretty turn is one sum over many requests
 * (one real row mixes both rows), and the queries price sums per model, so the cost code cannot
 * tell. A Pretty turn carries the CLI's own dollars, which already use the right row; only an
 * estimate (a terminal turn, the API value) uses this base row, and it can only be too low.
 */
const HAIKU_5_5: ModelPrice = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheCreate: 0.125, cacheCreate1h: 0.2 };

/**
 * Prefix entries, family by family. The current generation and the prior one are
 * both here: a history import reads OLD transcripts by definition, so a table that
 * covered only current models would value an imported month at nearly zero. This
 * repo has really seen `claude-opus-4-8` and `claude-sonnet-4-6`
 * (tests/fixtures/claude-stream.jsonl, tests/sessions/token-usage.test.ts).
 */
const PREFIXES: ReadonlyArray<readonly [string, ModelPrice]> = [
  ['claude-fable-5-2', FABLE_5_2],
  // The same rates as Opus 5.5 (Anthropic's pricing page, read 2026-12-21).
  ['claude-opus-5-6', OPUS_5_5],
  ['claude-opus-5-5', OPUS_5_5],
  ['claude-sonnet-5-5', SONNET_5_5],
  ['claude-fable-5-1', FABLE_5_1],
  ['claude-fable-5', FABLE],
  ['claude-mythos-5', FABLE],
  ['claude-opus-5', OPUS],
  ['claude-opus-4-8', OPUS],
  ['claude-opus-4-7', OPUS],
  ['claude-opus-4-6', OPUS],
  ['claude-sonnet-5', SONNET_5],
  ['claude-sonnet-4-6', SONNET],
  ['claude-haiku-5-5', HAIKU_5_5],
  ['claude-haiku-5', HAIKU],
  ['claude-haiku-4-5', HAIKU],
];

/**
 * Exact ids, checked before the prefix scan.
 *
 * **The tier aliases.** A thread opens with `terminal.config.model`, which is a
 * bare CLI alias (`overseer/prompts.ts` MODEL_FOR_TYPE, and the New Thread modal's
 * model select). The recorder replaces it the moment a frame names a real id, but a
 * turn that settles without a usage-bearing frame keeps the alias, and it must
 * still price. Each alias resolves to the model the CLI resolves it to today: real
 * terminal turns of November 2026 show `fable` as claude-fable-5-2 and `opus` as
 * claude-opus-5-5, so an alias carries the verified rates of that model.
 *
 * **The long-context variants.** `claude-opus-4-8[1m]` is a distinct id, and it is
 * listed explicitly so a future divergence from the base rate cannot be silently
 * swallowed by the `claude-opus-4-8` prefix. Today it carries the base rate,
 * because that is what the repo's own fixture bills it at (see the header).
 */
const EXACT: ReadonlyMap<string, ModelPrice> = new Map([
  ['fable', FABLE_5_2],
  ['opus', OPUS_5_5],
  ['sonnet', SONNET_5_5],
  ['haiku', HAIKU],
  ['claude-opus-5-6[1m]', OPUS_5_5],
  ['claude-opus-5-5[1m]', OPUS_5_5],
  ['claude-fable-5-2[1m]', FABLE_5_2],
  ['claude-sonnet-5-5[1m]', SONNET_5_5],
  ['claude-opus-5[1m]', OPUS],
  ['claude-opus-4-8[1m]', OPUS],
  ['claude-opus-4-7[1m]', OPUS],
  ['claude-sonnet-5[1m]', SONNET_5],
  ['claude-sonnet-4-6[1m]', SONNET],
]);

export function priceFor(model: string): ModelPrice | null {
  if (!model) return null;
  const exact = EXACT.get(model);
  if (exact) return exact;

  let best: ModelPrice | null = null;
  let bestLength = -1;
  for (const [prefix, p] of PREFIXES) {
    if (model.startsWith(prefix) && prefix.length > bestLength) {
      best = p;
      bestLength = prefix.length;
    }
  }
  return best;
}

export function notionalValueUsd(t: {
  model: string; input: number; output: number; cacheRead: number; cacheCreate: number;
}): number | null {
  const p = priceFor(t.model);
  if (!p) return null;
  return (t.input / 1e6) * p.input
       + (t.output / 1e6) * p.output
       + (t.cacheRead / 1e6) * p.cacheRead
       + (t.cacheCreate / 1e6) * p.cacheCreate;
}

/**
 * ## Voice mode (2026-11-28)
 *
 * Unlike everything above, this is REAL SPEND: voice runs on an OpenAI API key (the dedicated
 * `OPENAI_VOICE_API_KEY`), so these dollars are billed. Surfaces may call it "cost".
 *
 * The rates are OpenAI's list prices as read from the pricing page on 2026-11-28. They are an
 * ESTIMATE of the bill, not the bill: the OpenAI usage page is the source of truth.
 *
 *  - The Realtime models bill tokens, with separate rates for text and audio, and for cached input.
 *  - The speech-to-text pass that gives the daemon the owner's words bills its own tokens.
 *  - GPT-Live bills the seconds the session is open, and its backend model bills tokens. The standby
 *    rate is lower, but the provider reports one figure for the seconds, so every second is priced at
 *    the ACTIVE rate here: the estimate can be too high, never too low.
 */
export interface VoiceTokenPrice { textIn: number; cachedTextIn: number; audioIn: number; cachedAudioIn: number; textOut: number; audioOut: number }

const REALTIME_FULL: VoiceTokenPrice = { textIn: 4, cachedTextIn: 0.4, audioIn: 32, cachedAudioIn: 0.4, textOut: 24, audioOut: 64 };
const REALTIME_MINI: VoiceTokenPrice = { textIn: 0.6, cachedTextIn: 0.06, audioIn: 10, cachedAudioIn: 0.3, textOut: 2.4, audioOut: 20 };

/** Longest prefix wins, as above: `gpt-realtime-2.1-mini` must not price as `gpt-realtime-2.1`. */
const VOICE_TOKEN_PREFIXES: ReadonlyArray<readonly [string, VoiceTokenPrice]> = [
  ['gpt-realtime-2.1-mini', REALTIME_MINI],
  ['gpt-realtime-mini', REALTIME_MINI],
  ['gpt-realtime-2', REALTIME_FULL],
  ['gpt-realtime', REALTIME_FULL],
];
/** Dollars per minute of an open GPT-Live session, active rate. */
const VOICE_MINUTE_PREFIXES: ReadonlyArray<readonly [string, number]> = [['gpt-live-1', 0.05]];
/** Speech-to-text, dollars per million tokens (input, output) and per minute for a model billed by duration. */
const TRANSCRIBE: Readonly<Record<string, { input: number; output: number; minute: number }>> = {
  'gpt-4o-transcribe': { input: 2.5, output: 10, minute: 0.006 },
  'gpt-4o-mini-transcribe': { input: 1.25, output: 5, minute: 0.003 },
  'gpt-transcribe': { input: 0, output: 0, minute: 0.0045 },
};
/** The text models GPT-Live can hand its tools to, dollars per million tokens. */
const VOICE_BACKEND: Readonly<Record<string, { input: number; cached: number; output: number }>> = {
  'gpt-5.6-luna': { input: 0.2, cached: 0.02, output: 1.2 },
  'gpt-6-luna': { input: 0.1, cached: 0.01, output: 0.5 },
};

function longest<T>(table: ReadonlyArray<readonly [string, T]>, model: string): T | null {
  let best: T | null = null;
  let len = -1;
  for (const [prefix, v] of table) if (model.startsWith(prefix) && prefix.length > len) { best = v; len = prefix.length; }
  return best;
}

export interface VoiceUsageFigures {
  seconds: number;
  textIn: number; cachedTextIn: number; audioIn: number; cachedAudioIn: number; textOut: number; audioOut: number;
  transcribeIn: number; transcribeOut: number; transcribeSeconds: number;
  backendIn: number; backendCachedIn: number; backendOut: number;
}

/** The estimated cost of one voice session in dollars, or null for a model with no known rate. */
export function voiceCostUsd(s: { model: string; usage: VoiceUsageFigures; transcribeModel?: string; backendModel?: string }): number | null {
  const u = s.usage;
  const perMinute = longest(VOICE_MINUTE_PREFIXES, s.model);
  const perToken = longest(VOICE_TOKEN_PREFIXES, s.model);
  if (perMinute == null && !perToken) return null;
  let usd = 0;
  if (perMinute != null) usd += (u.seconds / 60) * perMinute;
  if (perToken) {
    usd += (u.textIn * perToken.textIn + u.cachedTextIn * perToken.cachedTextIn + u.audioIn * perToken.audioIn
      + u.cachedAudioIn * perToken.cachedAudioIn + u.textOut * perToken.textOut + u.audioOut * perToken.audioOut) / 1e6;
  }
  const t = s.transcribeModel ? TRANSCRIBE[s.transcribeModel] : undefined;
  if (t) usd += (u.transcribeIn * t.input + u.transcribeOut * t.output) / 1e6 + (u.transcribeSeconds / 60) * t.minute;
  const b = s.backendModel ? VOICE_BACKEND[s.backendModel] : undefined;
  if (b) usd += (u.backendIn * b.input + u.backendCachedIn * b.cached + u.backendOut * b.output) / 1e6;
  return usd;
}

/**
 * 4.18.0 pipeline voice providers: speech-to-text by the minute and speech by the character, list
 * prices of 2026-11-30 (vendor pages; ESTIMATES, plans differ). The Haiku mind runs on the owner's
 * Claude plan, so it adds no dollars here (its tokens are in the usage ledger).
 */
export const VOICE_STT_PER_MINUTE: Record<string, number> = { openai: 0.006, deepgram: 0.0077 };
export const VOICE_TTS_PER_1K_CHARS: Record<string, number> = { cartesia: 0.03, elevenlabs: 0.05, deepgram: 0.03 };

export function voicePipelineCostUsd(s: { provider: string; stt: string; usage: { sttSeconds?: number; ttsChars?: number } }): number | null {
  const tts = VOICE_TTS_PER_1K_CHARS[s.provider];
  const stt = VOICE_STT_PER_MINUTE[s.stt];
  if (tts == null || stt == null) return null;
  return ((s.usage.sttSeconds ?? 0) / 60) * stt + ((s.usage.ttsChars ?? 0) / 1000) * tts;
}

/**
 * The price that WEIGHS A PLUGIN BUDGET (plugins/assist-share.ts, and the meter of a plugin call
 * in routes/plugins.ts). It is the Analytics price, with one exception: claude-haiku-5-5 keeps the
 * weight it had before its Analytics price was corrected (the claude-haiku-4-5 rates). A budget
 * built on a share estimate must stop early, never late: a tenth of the weight would let a plugin
 * on Haiku use about ten times more of a usage limit before its budget stops it. Lowering this
 * weight is an owner decision of its own (AN-11, option C: Analytics only).
 */
export function budgetPriceFor(model: string): ModelPrice | null {
  const p = priceFor(model);
  // Each row that Analytics corrected keeps the weight it had before (AN-11: claude-haiku-5-5;
  // AN-13: claude-sonnet-5 and claude-fable-5-1).
  return p === HAIKU_5_5 ? HAIKU : p === SONNET_5 ? SONNET : p === FABLE_5_1 ? FABLE : p;
}

/** `notionalValueUsd` at the budget price: what a plugin call counts toward a plugin budget. */
export function budgetValueUsd(t: {
  model: string; input: number; output: number; cacheRead: number; cacheCreate: number;
}): number | null {
  const p = budgetPriceFor(t.model);
  if (!p) return null;
  return (t.input / 1e6) * p.input
       + (t.output / 1e6) * p.output
       + (t.cacheRead / 1e6) * p.cacheRead
       + (t.cacheCreate / 1e6) * p.cacheCreate;
}
