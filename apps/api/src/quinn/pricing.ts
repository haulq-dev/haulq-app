/**
 * What a model call cost us, and what it costs the carrier in credits.
 * QUINN_BUILD_PLAN.md, "Credit model in code".
 *
 *   costUsd = (input×pIn + cacheWrite×wIn + cacheRead×rIn + output×pOut) / 1e6
 *   credits = max(1, ceil(costUsd × 100))       1 credit = 1 cent of AI cost
 *
 * The plan writes the cache prices as 1.25×pIn (write) and 0.1×pIn (read).
 * Writes are 1.25× on every model here. Reads are 0.1× on most models but
 * 0.05× on Sonnet 5.5 and Opus 5.5, so the table carries each model's own
 * read multiplier rather than assuming 0.1×. Prices are Anthropic's
 * first-party list prices per million tokens, checked 2026-12-11.
 *
 * Costs are kept in micro-dollars (millionths of a dollar), rounded up, so
 * they store as integers and never undercount.
 *
 * A question can make several calls (one per tool round). Each call is costed
 * here; `loop.ts` sums them and charges the question once, on the sum.
 */

import { routableModels } from './router.ts';

export interface ModelPrice {
  /** USD per million input tokens. */
  input: number;
  /** USD per million output tokens. */
  output: number;
  /** Multiplier on `input` for cache writes (5-minute TTL). */
  cacheWrite: number;
  /** Multiplier on `input` for cache reads. */
  cacheRead: number;
  /** Prices when one call's prompt passes `threshold` tokens (Haiku 5.5's long-prompt tier). */
  longPrompt?: { threshold: number; input: number; output: number };
}

/**
 * Keyed by exact model ID. Includes the models a server-side fallback can
 * answer on, because the served model is what gets billed.
 */
export const PRICES: Record<string, ModelPrice> = {
  'claude-haiku-5-5': {
    input: 0.1,
    output: 0.5,
    cacheWrite: 1.25,
    cacheRead: 0.1,
    longPrompt: { threshold: 100_000, input: 0.5, output: 2.5 },
  },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheWrite: 1.25, cacheRead: 0.05 },
  'claude-opus-5-5': { input: 4, output: 20, cacheWrite: 1.25, cacheRead: 0.05 },
  // Fallback models (server-side fallback "default" may serve a turn on these).
  'claude-sonnet-5': { input: 2, output: 10, cacheWrite: 1.25, cacheRead: 0.1 },
  'claude-opus-5': { input: 5, output: 25, cacheWrite: 1.25, cacheRead: 0.1 },
  'claude-opus-4-8': { input: 5, output: 25, cacheWrite: 1.25, cacheRead: 0.1 },
};

/**
 * Charged for a model with no row above: the most expensive row, so an
 * unknown model is never under-charged. `loop.ts` logs when it happens.
 */
const UNKNOWN_MODEL_PRICE: ModelPrice = Object.values(PRICES).reduce((a, b) =>
  b.input + b.output > a.input + a.output ? b : a,
);

export function priceFor(model: string): { price: ModelPrice; known: boolean } {
  const price = PRICES[model];
  return price ? { price, known: true } : { price: UNKNOWN_MODEL_PRICE, known: false };
}

export interface TokenCounts {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

/** One call's cost in micro-dollars, rounded up. */
export function costMicros(model: string, t: TokenCounts): number {
  const { price } = priceFor(model);
  const prompt = t.input + t.cacheWrite + t.cacheRead;
  const tier = price.longPrompt && prompt > price.longPrompt.threshold ? price.longPrompt : price;
  // Tokens × (USD per million tokens) is already micro-dollars.
  const micros =
    t.input * tier.input +
    t.cacheWrite * tier.input * price.cacheWrite +
    t.cacheRead * tier.input * price.cacheRead +
    t.output * tier.output;
  return Math.ceil(micros - 1e-9);
}

/** The shape of `usage` on a Messages API response that pricing reads. */
export interface UsageLike {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  /**
   * Per-attempt usage. With a server-side fallback, the declined attempt and
   * the rescue are billed separately, each at its own model's price.
   */
  iterations?: Array<{
    type: string;
    model?: string | null;
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number | null;
    cache_read_input_tokens?: number | null;
  }> | null;
}

export interface CallCost {
  costMicros: number;
  tokens: TokenCounts;
  /** Models billed with no price row (charged at the top rate). */
  unpricedModels: string[];
}

const counts = (u: {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}): TokenCounts => ({
  input: u.input_tokens,
  output: u.output_tokens,
  cacheWrite: u.cache_creation_input_tokens ?? 0,
  cacheRead: u.cache_read_input_tokens ?? 0,
});

/**
 * Cost one response. Prices each model attempt (`usage.iterations`) at its
 * own model's rate when the API reports them, else the whole usage at
 * `servedModel`.
 */
export function costOfCall(servedModel: string, usage: UsageLike): CallCost {
  const attempts = (usage.iterations ?? []).filter(
    (i) => i.type === 'message' || i.type === 'fallback_message',
  );
  const tokens = counts(usage);
  if (attempts.length === 0) {
    return {
      costMicros: costMicros(servedModel, tokens),
      tokens,
      unpricedModels: priceFor(servedModel).known ? [] : [servedModel],
    };
  }
  let total = 0;
  const unpriced: string[] = [];
  for (const a of attempts) {
    const model = a.model ?? servedModel;
    if (!priceFor(model).known) unpriced.push(model);
    total += costMicros(model, counts(a));
  }
  return { costMicros: total, tokens, unpricedModels: unpriced };
}

/** `max(1, ceil(costUsd × 100))`. A question always costs at least one credit. */
export function creditsForCost(totalCostMicros: number): number {
  // 1 credit = 1 cent = 10,000 micro-dollars.
  return Math.max(1, Math.ceil(totalCostMicros / 10_000));
}

/** Models the router can pick that have no price. Empty, or `pricing.test.ts` fails. */
export function unpricedRoutableModels(): string[] {
  return routableModels().filter((m) => !PRICES[m]);
}
