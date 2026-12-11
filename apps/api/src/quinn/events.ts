/**
 * The events `POST /v1/quinn/messages` streams. QUINN_BUILD_PLAN.md 1.1.
 *
 * Wire format is standard SSE, one event per message:
 *
 *     event: <type>
 *     data: <JSON of the event without `type`>
 *
 * In order, for one question:
 *
 *   conversation  once, first. `{ conversationId, questionId, model, entryPoint }`.
 *                 Keep `conversationId` and send it back to continue the thread.
 *   text          any number. `{ delta }`: append to the answer as it arrives.
 *   tool_status   around each skill call. `{ toolUseId, tool, label, state }`,
 *                 state 'running' then 'done' or 'error'. `label` is
 *                 user-facing ("Checking invoices…").
 *   card          after a reporting skill succeeds. `{ toolUseId, card }`: a
 *                 dashboard panel built in code from the skill's output
 *                 (cards.ts). Draw it above the answer; a later card with the
 *                 same `card.source` replaces the earlier one.
 *   followups     at most once, just before `done`. `{ suggestions }`: up to
 *                 three next questions, shown as chips. Often absent.
 *   done          once, last, on success. `{ messageId, conversationId,
 *                 stopReason, credits, creditsAvailable }`. `messageId` is the
 *                 answer to send thumbs up/down for. `stopReason` is the
 *                 model's, plus 'tool_round_limit' when Quinn stopped after 8
 *                 tool rounds. `credits` is what this question was charged.
 *   error         once, last, instead of `done`. `{ code, explanation }`.
 *                 Nothing was charged. Codes: 'insufficient_credits',
 *                 'daily_limit', 'quinn_unavailable'.
 *
 * A refusal ends with `done` and `stopReason: 'refusal'`; Quinn's polite
 * "can't help with that" arrives as a `text` event first, and the tokens
 * used are charged (plan: "a completed refusal charges the tokens it used").
 *
 * 1.5's web UI and 2.1's iPhone client read these; change them additively.
 */

import type { QuinnCard } from './cards.ts';

export type QuinnEvent =
  | { type: 'conversation'; conversationId: string; questionId: string; model: string; entryPoint: string }
  | { type: 'text'; delta: string }
  | {
      type: 'tool_status';
      toolUseId: string;
      tool: string;
      label: string;
      state: 'running' | 'done' | 'error';
    }
  | { type: 'card'; toolUseId: string; card: QuinnCard }
  | { type: 'followups'; suggestions: string[] }
  | {
      type: 'done';
      messageId: string;
      conversationId: string;
      stopReason: string;
      credits: number;
      creditsAvailable: number;
    }
  | { type: 'error'; code: 'insufficient_credits' | 'daily_limit' | 'quinn_unavailable'; explanation: string };

/** Serialize one event as an SSE frame. */
export function sseFrame(event: QuinnEvent): string {
  const { type, ...data } = event;
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Parse a whole SSE body back into events. For tests and the web client. */
export function parseSse(body: string): QuinnEvent[] {
  return body
    .split('\n\n')
    .filter((frame) => frame.trim())
    .map((frame) => {
      const type = /^event: (.+)$/m.exec(frame)?.[1];
      const data = /^data: (.+)$/m.exec(frame)?.[1];
      return { type, ...(data ? JSON.parse(data) : {}) } as QuinnEvent;
    });
}
