/**
 * The Claude client Quinn uses. QUINN_BUILD_PLAN.md 1.1.
 *
 * One `new Anthropic()` for the process, built on first use, so a server
 * with `QUINN_ENABLED=false` (or tests) never needs credentials. It resolves
 * them the SDK's usual way: `ANTHROPIC_API_KEY`, or an `ant auth login`
 * profile.
 *
 * The loop talks to `QuinnModelClient`, not to the SDK directly, so tests
 * inject a stub (`BuildOptions.quinnClient`) and no test calls the real API.
 * Calls go through `client.beta.messages.stream()` because the server-side
 * fallback (`server-side-fallback-2026-07-01`, `fallbacks: "default"`) is a
 * beta parameter. Haiku calls use the same path without the beta.
 */

import Anthropic from '@anthropic-ai/sdk';
import type { BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages/messages';

export type QuinnStreamParams = BetaMessageStreamParams;

/** The slice of the SDK's `BetaMessageStream` the loop uses. */
export interface QuinnModelStream {
  on(event: 'text', listener: (delta: string) => void): unknown;
  finalMessage(): Promise<Anthropic.Beta.BetaMessage>;
}

export interface QuinnModelClient {
  stream(params: QuinnStreamParams, options?: { signal?: AbortSignal | undefined }): QuinnModelStream;
}

let shared: Anthropic | undefined;

/** The real client. The SDK retries 429s and 5xx itself (2 retries by default). */
export function createQuinnModelClient(): QuinnModelClient {
  return {
    stream(params, options) {
      shared ??= new Anthropic();
      return shared.beta.messages.stream(params, options?.signal ? { signal: options.signal } : undefined);
    },
  };
}
