import { describe, it, expect } from 'vitest';
import { HARNESSES } from '../providers/catalog.js';
import { priceFor, notionalValueUsd, budgetPriceFor, budgetValueUsd } from './pricing.js';
import { MODEL_FOR_TYPE } from '../overseer/prompts.js';
import { OPENCODE_DEFAULT_MODELS } from '../providers/opencode.js';

describe('pricing', () => {
  it('prices a known model per million tokens', () => {
    const v = notionalValueUsd({ model: 'claude-opus-5', input: 1_000_000, output: 0, cacheRead: 0, cacheCreate: 0 })!;
    expect(v).toBeCloseTo(5, 5);
  });

  it('adds every token class', () => {
    const v = notionalValueUsd({ model: 'claude-sonnet-4-6', input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheCreate: 1_000_000 })!;
    expect(v).toBeCloseTo(3 + 15 + 0.3 + 3.75, 5);
  });

  // An unpriced model must not silently price at zero — the caller has to be able to
  // tell "this cost nothing" from "we do not know what this would have cost".
  it('returns null for an unknown model', () => {
    expect(priceFor('some-future-model')).toBeNull();
    expect(notionalValueUsd({ model: 'some-future-model', input: 999, output: 999, cacheRead: 0, cacheCreate: 0 })).toBeNull();
  });

  it('matches a dated model id by prefix', () => {
    expect(priceFor('claude-haiku-4-5-20251001')).not.toBeNull();
  });

  /*
   * A history import reads OLD transcripts by definition. Dispatch has really run
   * these two — tests/fixtures/claude-stream.jsonl and
   * tests/sessions/token-usage.test.ts — so dropping them would value an imported
   * month at nearly zero, and would also regress routes/state.ts, whose cost chip
   * disappears (AgentDetailHeader.tsx hides a falsy value) when priceFor returns
   * null for a 4-x thread.
   */
  it('prices the prior generation, not just the current one', () => {
    for (const id of ['claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6']) {
      expect(priceFor(id), id).not.toBeNull();
    }
  });

  /*
   * The 1M-context variant is a DIFFERENT id from its base model, and a bare
   * `startsWith` scan would let the base entry swallow it. Exact ids are checked
   * before the prefix scan, and the prefix scan takes the longest match, so an
   * entry for the variant always wins over the shorter base prefix.
   */
  it('resolves each [1m] variant to its own family, not a neighbour', () => {
    // Asserted by VALUE, so a variant wired to the wrong family fails here.
    expect(priceFor('claude-opus-4-8[1m]')?.input).toBe(5);
    expect(priceFor('claude-sonnet-4-6[1m]')?.input).toBe(3);
  });

  it('still resolves an unknown suffix on a known base through the prefix scan', () => {
    expect(priceFor('claude-opus-4-8-20260101')?.input).toBe(5);
    expect(priceFor('claude-haiku-4-5-20251001')?.input).toBe(1);
  });

  /*
   * Reproduces a real billed run from this repo's own fixture, which is where the
   * Opus rates in the table come from. `claude-stream.jsonl`'s result frame reports
   * costUSD 0.2555315 for these token counts, with the cache write being a 1-hour
   * entry (2x input). Our flat table carries the 5-minute rate (1.25x), so the
   * documented under-count is exactly the cache-write term and nothing else.
   */
  it('reproduces the fixture run once the 1h cache write is priced at 2x', () => {
    const p = priceFor('claude-opus-4-8[1m]')!;
    const withOneHourCacheWrite =
      (12865 / 1e6) * p.input
      + (877 / 1e6) * p.output
      + (62823 / 1e6) * p.cacheRead
      + (13787 / 1e6) * (p.input * 2);
    expect(withOneHourCacheWrite).toBeCloseTo(0.2555315, 7);
  });
});

/* ------------------------------------------------------------------------- */

/** Read both the shared picker catalog and daemon-owned OpenCode defaults. */
function spawnableFromHarnesses(): string[] {
  const shared = HARNESSES.flatMap((h) => h.models.map((m) => m.model)).filter((m): m is string => m !== null);
  return [...shared, ...OPENCODE_DEFAULT_MODELS.map((m) => m.model)];
}

/**
 * Models Dispatch can spawn but deliberately does not price. Each one needs a
 * reason, because the alternative — inventing a number — would put a fabricated
 * figure in a headline tile.
 */
const UNPRICED: Record<string, string> = {
  // OpenAI models, run through the Codex CLI. Dispatch has no published price
  // source for them, so their tokens are counted in the token totals but never
  // priced. Add a real entry here the day a source exists — never a guess.
  'gpt-6.2-sol': 'no published price source in this repo',
  'gpt-6.2-astra': 'no published price source in this repo',
  'gpt-6-astra': 'no published price source in this repo',
  'gpt-6.1-sol': 'no published price source in this repo',
  'gpt-6.1-terra': 'no published price source in this repo',
  'gpt-6-luna': 'no published price source in this repo',
  // Grok Pretty threads DO record turns now (grok-translate.ts response_completed
  // frames carry per-call usage), so this model reaches the price table — but the
  // repo's designated price source (the claude-api skill) covers Anthropic models
  // only, and inventing an xAI rate would put a fabricated figure in a headline
  // tile. Its tokens are counted, and the summary marks the value partial.
  'grok-4.5': 'no published price source in this repo; tokens counted, value marked partial',
  // OpenCode threads run OpenRouter models, whose REAL per-turn dollar cost arrives on the
  // wire (ACP usage_update.cost) and rides the result footer as total_cost_usd — a price
  // table here would duplicate a number the provider already reports authoritatively.
  // Most entries use OpenRouter "-latest" aliases, which auto-resolve to the current
  // flagship; the alias string itself never reaches a price table, so every alias needs
  // its own documented exclusion.
  'openrouter/~anthropic/claude-opus-latest': 'real cost arrives via ACP usage_update, not a price table',
  'openrouter/~anthropic/claude-fable-latest': 'real cost arrives via ACP usage_update, not a price table',
  'openrouter/~anthropic/claude-sonnet-latest': 'real cost arrives via ACP usage_update, not a price table',
  'openrouter/~openai/gpt-sol-latest': 'real cost arrives via ACP usage_update, not a price table',
  'openrouter/~openai/gpt-terra-latest': 'real cost arrives via ACP usage_update, not a price table',
  'openrouter/~openai/gpt-luna-latest': 'real cost arrives via ACP usage_update, not a price table',
  'openrouter/~openai/gpt-astra-latest': 'real cost arrives via ACP usage_update, not a price table',
  'openrouter/~google/gemini-pro-latest': 'real cost arrives via ACP usage_update, not a price table',
  'openrouter/~google/gemini-flash-latest': 'real cost arrives via ACP usage_update, not a price table',
  'openrouter/~x-ai/grok-latest': 'real cost arrives via ACP usage_update, not a price table',
  'openrouter/~z-ai/glm-latest': 'real cost arrives via ACP usage_update, not a price table',
  'openrouter/~z-ai/glm-flash-latest': 'real cost arrives via ACP usage_update, not a price table',
  'openrouter/~moonshotai/kimi-latest': 'real cost arrives via ACP usage_update, not a price table',
  'openrouter/~deepseek/deepseek-pro-latest': 'real cost arrives via ACP usage_update, not a price table',
  'openrouter/~deepseek/deepseek-flash-latest': 'real cost arrives via ACP usage_update, not a price table',
  'openrouter/qwen/qwen3.8-max-0902': 'real cost arrives via ACP usage_update, not a price table',
  'openrouter/minimax/minimax-m3': 'real cost arrives via ACP usage_update, not a price table',
  'openrouter/meta-llama/llama-4-maverick': 'real cost arrives via ACP usage_update, not a price table',
  'openrouter/mistralai/mistral-medium-3-5': 'real cost arrives via ACP usage_update, not a price table',
  // Antigravity reports tokens and no cost, and the table has no Gemini rates: these turns show no cost.
  'gemini-4-neon-high': 'no Gemini price table; the Antigravity CLI reports no cost',
  'gemini-4-neon-xhigh': 'no Gemini price table; the Antigravity CLI reports no cost',
  'gemini-4-neon-medium': 'no Gemini price table; the Antigravity CLI reports no cost',
  'gemini-4-neon-low': 'no Gemini price table; the Antigravity CLI reports no cost',
  'gemini-4-hydrogen-high': 'no Gemini price table; the Antigravity CLI reports no cost',
  'gemini-4-hydrogen-xhigh': 'no Gemini price table; the Antigravity CLI reports no cost',
  'gemini-4-hydrogen-medium': 'no Gemini price table; the Antigravity CLI reports no cost',
  'gemini-4-hydrogen-low': 'no Gemini price table; the Antigravity CLI reports no cost',
  'gemini-3.8-flash-high': 'no Gemini price table; the Antigravity CLI reports no cost',
  'gemini-3.8-flash-medium': 'no Gemini price table; the Antigravity CLI reports no cost',
  'gemini-3.8-flash-low': 'no Gemini price table; the Antigravity CLI reports no cost',
};

/*
 * The three current models, verified by an exact solve on 423 real per-model `costUSD`
 * values from the CLI (`costBasis: "list"`, maximum error $0.00000). The family prefix
 * rates (Fable 10/50, Opus 5/25, Sonnet 3/15, cache read 0.1x input) priced them 1.7x
 * to 2.0x too high.
 */
describe('the verified prices of the current models', () => {
  // One real result frame of claude-opus-5-5. The CLI reported costUSD 4.868200999999998.
  const REAL = { model: 'claude-opus-5-5', input: 170, output: 49_709, cacheRead: 12_456_265, cacheCreate: 172_761 };
  const REAL_COST_USD = 4.868201;

  it('reproduces a real CLI figure for claude-opus-5-5 at the 1-hour cache write rate', () => {
    const p = priceFor(REAL.model)!;
    const atOneHour = (REAL.input * p.input + REAL.output * p.output + REAL.cacheRead * p.cacheRead + REAL.cacheCreate * p.cacheCreate1h!) / 1e6;
    expect(atOneHour).toBeCloseTo(REAL_COST_USD, 9);
  });

  it('values the same frame at the 5-minute cache write rate, which never overstates', () => {
    const v = notionalValueUsd(REAL)!;
    // 0.00068 + 0.99418 + 2.491253 + 0.863805
    expect(v).toBeCloseTo(4.349918, 9);
    expect(v).toBeLessThanOrEqual(REAL_COST_USD);
  });

  it('prices each of the three models at its verified rates', () => {
    expect(priceFor('claude-opus-5-5')).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheCreate: 5, cacheCreate1h: 8 });
    // Opus 5.6 has the rates of Opus 5.5, not those of its `claude-opus-5` prefix.
    expect(priceFor('claude-opus-5-6')).toEqual(priceFor('claude-opus-5-5'));
    expect(priceFor('claude-opus-5-6[1m]')).toEqual(priceFor('claude-opus-5-5'));
    expect(priceFor('claude-fable-5-2')).toEqual({ input: 8, output: 40, cacheRead: 0.2, cacheCreate: 10, cacheCreate1h: 16 });
    expect(priceFor('claude-sonnet-5-5')).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheCreate: 2.5, cacheCreate1h: 4 });
  });

  it('prices the [1m] variants and a dated id the same as the base id', () => {
    for (const id of ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5']) {
      expect(priceFor(`${id}[1m]`), id).toEqual(priceFor(id));
      expect(priceFor(`${id}-20261101`), id).toEqual(priceFor(id));
    }
  });

  it('prices each tier alias as the model the CLI resolves it to today', () => {
    // Real terminal turns of November 2026: `fable` ran claude-fable-5-2 and `opus` ran claude-opus-5-5.
    expect(priceFor('opus')).toEqual(priceFor('claude-opus-5-5'));
    expect(priceFor('fable')).toEqual(priceFor('claude-fable-5-2'));
    expect(priceFor('sonnet')).toEqual(priceFor('claude-sonnet-5-5'));
    // The `haiku` alias row is not changed by AN-11 (only the claude-haiku-5-5 row is): it keeps the claude-haiku-4-5 rates.
    expect(priceFor('haiku')).toEqual(priceFor('claude-haiku-4-5'));
  });

  it('does not change the models that are not verified', () => {
    expect(priceFor('claude-opus-5')).toEqual({ input: 5, output: 25, cacheRead: 0.5, cacheCreate: 6.25 });
    expect(priceFor('claude-opus-5[1m]')).toEqual(priceFor('claude-opus-5'));
    expect(priceFor('claude-fable-5')).toEqual({ input: 10, output: 50, cacheRead: 1, cacheCreate: 12.5 });
    expect(priceFor('claude-mythos-5')).toEqual(priceFor('claude-fable-5'));
    expect(priceFor('claude-sonnet-4-6')).toEqual({ input: 3, output: 15, cacheRead: 0.30000000000000004, cacheCreate: 3.75 });
    expect(priceFor('claude-sonnet-4-6[1m]')).toEqual(priceFor('claude-sonnet-4-6'));
  });

  describe('claude-sonnet-5 and claude-fable-5-1 (owner decision AN-13: correct in Analytics only)', () => {
    // Source: https://platform.claude.com/docs/en/about-claude/pricing (read 2026-11-28).
    const SONNET_5 = { input: 2, output: 10, cacheRead: 0.2, cacheCreate: 2.5, cacheCreate1h: 4 };
    const FABLE_5_1 = { input: 10, output: 50, cacheRead: 0.25, cacheCreate: 12.5, cacheCreate1h: 20 };
    const OLD_SONNET = { input: 3, output: 15, cacheRead: 0.30000000000000004, cacheCreate: 3.75 };
    const OLD_FABLE = { input: 10, output: 50, cacheRead: 1, cacheCreate: 12.5 };

    it('claude-sonnet-5 is $2 input and $10 output, with a $0.20 cache read', () => {
      expect(priceFor('claude-sonnet-5')).toEqual(SONNET_5);
      expect(priceFor('claude-sonnet-5[1m]')).toEqual(SONNET_5);
      expect(priceFor('claude-sonnet-5-20260601')).toEqual(SONNET_5); // a dated id
      expect(notionalValueUsd({ model: 'claude-sonnet-5', input: 1e6, output: 1e6, cacheRead: 1e6, cacheCreate: 1e6 })).toBeCloseTo(2 + 10 + 0.2 + 2.5, 9);
    });

    it('claude-fable-5-1 reads the cache at $0.25, not at $1.00', () => {
      expect(priceFor('claude-fable-5-1')).toEqual(FABLE_5_1);
      expect(priceFor('claude-fable-5-1[1m]')).toEqual(FABLE_5_1);
      expect(notionalValueUsd({ model: 'claude-fable-5-1', input: 0, output: 0, cacheRead: 1e6, cacheCreate: 0 })).toBeCloseTo(0.25, 9);
    });

    it('does not change the rows beside them', () => {
      expect(priceFor('claude-sonnet-5-5')).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheCreate: 2.5, cacheCreate1h: 4 });
      expect(priceFor('claude-sonnet-4-6')).toEqual(OLD_SONNET);
      expect(priceFor('claude-fable-5')).toEqual(OLD_FABLE);
      expect(priceFor('claude-fable-5-2')).toEqual({ input: 8, output: 40, cacheRead: 0.2, cacheCreate: 10, cacheCreate1h: 16 });
      expect(priceFor('claude-mythos-5-1')).toEqual(OLD_FABLE);
    });

    it('keeps the old weight for plugin budgets', () => {
      expect(budgetPriceFor('claude-sonnet-5')).toEqual(OLD_SONNET);
      expect(budgetPriceFor('claude-sonnet-5[1m]')).toEqual(OLD_SONNET);
      expect(budgetPriceFor('claude-fable-5-1')).toEqual(OLD_FABLE);
      expect(budgetValueUsd({ model: 'claude-fable-5-1', input: 0, output: 0, cacheRead: 1e6, cacheCreate: 0 })).toBeCloseTo(1, 9);
      expect(budgetValueUsd({ model: 'claude-sonnet-5', input: 1e6, output: 1e6, cacheRead: 0, cacheCreate: 0 })).toBeCloseTo(18, 9);
    });
  });

  describe('claude-haiku-5-5 (owner decision AN-11: correct in Analytics only)', () => {
    it('has the verified base rates, not the rates of claude-haiku-4-5', () => {
      // https://platform.claude.com/docs/en/about-claude/pricing, "Claude Haiku 5.5 (for prompts up to 100,000 tokens)".
      expect(priceFor('claude-haiku-5-5')).toEqual({ input: 0.1, output: 0.5, cacheRead: 0.01, cacheCreate: 0.125, cacheCreate1h: 0.2 });
      expect(priceFor('claude-haiku-5-5-20261001')).toEqual(priceFor('claude-haiku-5-5')); // a dated id
    });

    it('reproduces real CLI figures, with and without cache tokens', () => {
      // model_usage_since_last_result rows of Claude Code 2.1.332; a web search is $0.01 and is not a token.
      const v = (input: number, output: number, cacheRead = 0, cacheCreate = 0) =>
        notionalValueUsd({ model: 'claude-haiku-5-5', input, output, cacheRead, cacheCreate });
      expect(v(26_130, 3089)).toBeCloseTo(0.0141575 - 1 * 0.01, 10);
      expect(v(1_318_692, 160_304)).toBeCloseTo(0.5920212 - 38 * 0.01, 10);
      expect(v(4, 1530, 4767, 22_955)).toBeCloseTo(0.003682445, 10); // 5-minute cache write, no web search
    });

    it('does not change a claude-haiku-4-5 row or the other Haiku generations', () => {
      const old = { input: 1, output: 5, cacheRead: 0.1, cacheCreate: 1.25 };
      expect(priceFor('claude-haiku-4-5')).toEqual(old);
      expect(priceFor('claude-haiku-4-5-20251001')).toEqual(old);
      expect(priceFor('claude-haiku-5')).toEqual(old);
      expect(priceFor('haiku')).toEqual(old);
    });

    it('keeps the old weight for plugin budgets: budgetPriceFor and budgetValueUsd', () => {
      const old = { input: 1, output: 5, cacheRead: 0.1, cacheCreate: 1.25 };
      expect(budgetPriceFor('claude-haiku-5-5')).toEqual(old);
      expect(budgetPriceFor('claude-haiku-5-5-20261001')).toEqual(old);
      expect(budgetPriceFor('haiku')).toEqual(old);
      expect(budgetValueUsd({ model: 'claude-haiku-5-5', input: 1e6, output: 1e6, cacheRead: 0, cacheCreate: 0 })).toBeCloseTo(6, 10);
      // Every other model weighs a budget at its Analytics price.
      for (const model of ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-4-5', 'opus', 'sonnet', 'claude-opus-5']) {
        expect(budgetPriceFor(model)).toEqual(priceFor(model));
      }
      expect(budgetPriceFor('no-such-model')).toBeNull();
      expect(budgetValueUsd({ model: 'no-such-model', input: 1, output: 1, cacheRead: 0, cacheCreate: 0 })).toBeNull();
    });
  });
});

describe('every model Dispatch can spawn either prices or is a documented exclusion', () => {
  it('covers the New Thread modal', async () => {
    const spawnable = await spawnableFromHarnesses();
    // Guard the reader: if HARNESSES ever stops carrying real model ids, the
    // loop below would pass vacuously.
    expect(spawnable.length).toBeGreaterThanOrEqual(8);

    const unpriced = spawnable.filter((m) => priceFor(m) === null && !(m in UNPRICED));
    expect(unpriced, `spawnable but unpriced — add a price or a documented exclusion: ${unpriced.join(', ')}`).toEqual([]);
  });

  it('covers the per-agent-type defaults', () => {
    const tiers = Object.values(MODEL_FOR_TYPE);
    expect(tiers.length).toBeGreaterThan(0);
    const unpriced = tiers.filter((m) => priceFor(m) === null && !(m in UNPRICED));
    expect(unpriced, `MODEL_FOR_TYPE tier with no price: ${unpriced.join(', ')}`).toEqual([]);
  });

  it('prices the bare CLI tier aliases a turn can open with', () => {
    // The recorder overwrites these the moment a frame names a real id, but a turn
    // that settles with no usage-bearing frame keeps the alias.
    for (const alias of ['fable', 'opus', 'sonnet', 'haiku']) {
      expect(priceFor(alias), alias).not.toBeNull();
    }
  });
});
