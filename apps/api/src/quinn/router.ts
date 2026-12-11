/**
 * Which model answers which question. QUINN_BUILD_PLAN.md, "Decisions made up front".
 *
 * Routing is by entry point, in code. No AI classifier: deterministic, free,
 * testable. Tune it after the cost test (1.8).
 *
 *   chat              typed questions in the chat panel   Sonnet 5.5, effort low
 *   draft             drafting (emails, invoices; Phase 2) Sonnet 5.5, effort medium
 *   lookup            preset chips that are pure lookups  Haiku 5.5, effort low
 *   summary           workflow summaries, weekly digest   Haiku 5.5, effort low
 *   dispatch          the Dispatch button (Phase 2)       Opus 5.5, effort medium
 *   month_end_review  the month-end review button        Opus 5.5, effort medium
 *
 * Thinking stays adaptive on every route. Never `{type: "disabled"}`: Opus 5.5
 * and Sonnet 5.5 return a 400 for it.
 */

export const QUINN_MODELS = {
  haiku: 'claude-haiku-5-5',
  sonnet: 'claude-sonnet-5-5',
  opus: 'claude-opus-5-5',
} as const;

export type QuinnModel = (typeof QUINN_MODELS)[keyof typeof QUINN_MODELS];

export const ENTRY_POINTS = ['chat', 'draft', 'lookup', 'summary', 'dispatch', 'month_end_review'] as const;
export type EntryPoint = (typeof ENTRY_POINTS)[number];

export type Effort = 'low' | 'medium' | 'high';

export interface Route {
  entryPoint: EntryPoint;
  model: QuinnModel;
  effort: Effort;
  /** Credits reserved before the first call. The plan's caps: Haiku 5, Sonnet 25, Opus 100. */
  holdCredits: number;
  maxTokens: number;
  /**
   * Send beta `server-side-fallback-2026-07-01` with `fallbacks: "default"`,
   * so a refused turn retries on a fallback model. Sonnet 5.5 and Opus 5.5
   * only; Haiku 5.5 has no server-side fallback.
   */
  serverFallback: boolean;
}

const HOLD: Record<QuinnModel, number> = {
  'claude-haiku-5-5': 5,
  'claude-sonnet-5-5': 25,
  'claude-opus-5-5': 100,
};

function route(entryPoint: EntryPoint, model: QuinnModel, effort: Effort, maxTokens: number): Route {
  return {
    entryPoint,
    model,
    effort,
    holdCredits: HOLD[model],
    maxTokens,
    serverFallback: model !== QUINN_MODELS.haiku,
  };
}

const ROUTES: Record<EntryPoint, Route> = {
  chat: route('chat', QUINN_MODELS.sonnet, 'low', 16_000),
  draft: route('draft', QUINN_MODELS.sonnet, 'medium', 16_000),
  lookup: route('lookup', QUINN_MODELS.haiku, 'low', 8_000),
  summary: route('summary', QUINN_MODELS.haiku, 'low', 8_000),
  dispatch: route('dispatch', QUINN_MODELS.opus, 'medium', 32_000),
  month_end_review: route('month_end_review', QUINN_MODELS.opus, 'medium', 32_000),
};

export function routeFor(entryPoint: EntryPoint): Route {
  return ROUTES[entryPoint];
}

/** Every model the router can pick. `pricing.test.ts` checks each has a price. */
export function routableModels(): QuinnModel[] {
  return [...new Set(ENTRY_POINTS.map((e) => ROUTES[e].model))];
}
