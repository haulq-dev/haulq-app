/**
 * The question loop. QUINN_BUILD_PLAN.md 1.1 and 1.3.
 *
 * `askQuinn` is the one entry point: one carrier question in, a stream of
 * `QuinnEvent`s out (see `events.ts`), the answer stored and charged.
 *
 *   1. Route by entry point (`router.ts`). Place a credit hold for the route's
 *      cap. Refusal → an `error` event, nothing charged.
 *   2. Replay the conversation's stored turns unchanged, then the new user
 *      turn: [volatile context, question].
 *   3. Manual streaming tool loop: `client.stream()` → `finalMessage()`.
 *      Check `stop_reason` before reading content. On `tool_use`, run every
 *      requested skill (in parallel), send all results back in one user turn,
 *      repeat. At most 8 tool rounds.
 *   4. Store every new turn (user, assistant with full content blocks incl.
 *      thinking, tool results) and charge the question once, on the summed
 *      cost of all its model calls, in one transaction.
 *
 * Errors (API error, timeout, dropped stream, our own bug) store nothing,
 * release the hold and charge nothing. A completed refusal is stored and
 * charged for the tokens it used.
 *
 * Follow-up chips come from a marker line at the end of the answer
 * (`followups.ts`). `FollowupsFilter` keeps that line out of the streamed
 * text and turns it into the `followups` event. No tool, no extra call.
 *
 * Request shape on every call: tools sorted by name (strict), system prompt,
 * playbook with the cache breakpoint, plus automatic caching on the growing
 * conversation; `thinking: adaptive`; explicit `effort`; `tool_choice` never
 * set (so `auto`); Sonnet/Opus add the server-side fallback beta.
 */

import type Anthropic from '@anthropic-ai/sdk';
import { randomUUID } from 'node:crypto';
import {
  appendQuinnMessage,
  createQuinnConversation,
  CreditError,
  creditBalance,
  getQuinnConversation,
  listQuinnMessages,
  placeHold,
  releaseHold,
  setQuinnMessageCredits,
  settleHold,
  withTransaction,
  type Scope,
} from '@haulq/db';
import { cardFor } from './cards.ts';
import type { QuinnModelClient, QuinnStreamParams } from './client.ts';
import type { QuinnEvent } from './events.ts';
import { FollowupsFilter } from './followups.ts';
import { costOfCall, creditsForCost, type CallCost } from './pricing.ts';
import { PLAYBOOK, SYSTEM_PROMPT, userContext } from './prompt.ts';
import { routeFor, type EntryPoint, type Route } from './router.ts';
import { getSkill, runSkill, toolsFor } from './skills/registry.ts';
import { DEFAULT_TIME_ZONE } from './skills/shape.ts';
import type { Plan, Role } from './skills/types.ts';

type MessageParam = Anthropic.Beta.BetaMessageParam;
type ToolResult = Anthropic.Beta.BetaToolResultBlockParam;

export const MAX_TOOL_ROUNDS = 8;
export const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

export const REFUSAL_TEXT =
  "Sorry, I can't help with that one. I can answer questions about your loads, invoices, paperwork and brokers.";
export const ROUND_LIMIT_TEXT =
  "\n\nI looked up as much as I can for one question. Ask me to keep going, or narrow the question down.";

export interface AskQuinnInput {
  scope: Scope;
  role: Role;
  plan: Plan;
  /** The person asking. Null only for non-user callers (not used in Phase 1). */
  userId: string | null;
  /** Their email or name, for the context line. */
  userLabel: string | null;
  orgName: string;
  entryPoint: EntryPoint;
  question: string;
  /** Continue a conversation. Null or absent starts a new one. */
  conversationId?: string | null | undefined;
  /** The asker's IANA time zone. Dates, times and calendar months use it. Default America/Chicago. */
  timeZone?: string | null | undefined;
}

export interface AskQuinnDeps {
  client: QuinnModelClient;
  /** `QUINN_DAILY_CREDITS_PER_ORG`. */
  dailyCap: number;
  signal?: AbortSignal | undefined;
  now?: () => Date;
  log?: {
    warn: (obj: object, msg: string) => void;
    error: (obj: object, msg: string) => void;
  };
}

export type AskQuinnResult =
  | { ok: true; conversationId: string; messageId: string; stopReason: string; credits: number }
  | { ok: false; code: 'conversation_not_found' | 'insufficient_credits' | 'daily_limit' | 'quinn_unavailable' };

/** Raised before anything streams: the conversation id isn't this user's. */
export class ConversationNotFoundError extends Error {
  constructor() {
    super('conversation not found');
    this.name = 'ConversationNotFoundError';
  }
}

/** Build one request. Exported for tests: the request shape is the contract with the API. */
export function buildParams(route: Route, tools: Anthropic.Beta.BetaTool[], messages: MessageParam[]): QuinnStreamParams {
  return {
    model: route.model,
    max_tokens: route.maxTokens,
    // Rendered tools → system → messages. The breakpoint on the playbook
    // caches tools + system prompt + playbook as one prefix.
    tools,
    system: [
      { type: 'text', text: SYSTEM_PROMPT },
      { type: 'text', text: PLAYBOOK, cache_control: { type: 'ephemeral' } },
    ],
    messages,
    // Automatic caching of the conversation so far: each tool round re-reads it.
    cache_control: { type: 'ephemeral' },
    thinking: { type: 'adaptive' },
    output_config: { effort: route.effort },
    ...(route.serverFallback ? { betas: [FALLBACK_BETA], fallbacks: 'default' as const } : {}),
  };
}

/**
 * Answer one question. Emits events as it goes; resolves when the question
 * is settled. Throws only `ConversationNotFoundError`, before emitting
 * anything; every other failure becomes an `error` event.
 */
export async function askQuinn(
  input: AskQuinnInput,
  deps: AskQuinnDeps,
  emit: (event: QuinnEvent) => void,
): Promise<AskQuinnResult> {
  const s = input.scope;
  const route = routeFor(input.entryPoint);
  const now = deps.now ?? (() => new Date());

  // --- conversation ------------------------------------------------------
  let conversationId: string;
  let history: MessageParam[] = [];
  if (input.conversationId) {
    const conv = await getQuinnConversation(s, input.conversationId);
    if (!conv || conv.userId !== input.userId) throw new ConversationNotFoundError();
    conversationId = conv.id;
    history = (await listQuinnMessages(s, conv.id)).map(
      (m) => ({ role: m.role, content: m.content }) as MessageParam,
    );
  } else {
    conversationId = '';
  }

  // --- hold --------------------------------------------------------------
  let holdId: string;
  try {
    ({ holdId } = await placeHold(s, {
      credits: route.holdCredits,
      route: route.entryPoint,
      userId: input.userId ?? undefined,
      dailyCap: deps.dailyCap,
    }));
  } catch (err) {
    if (err instanceof CreditError && (err.code === 'insufficient_credits' || err.code === 'daily_limit')) {
      emit({ type: 'error', code: err.code, explanation: err.explanation });
      return { ok: false, code: err.code };
    }
    throw err;
  }

  if (!conversationId) {
    const conv = await createQuinnConversation(s, {
      userId: input.userId,
      entryPoint: input.entryPoint,
      title: input.question.slice(0, 80),
    });
    conversationId = conv.id;
  }

  const questionId = randomUUID();
  emit({ type: 'conversation', conversationId, questionId, model: route.model, entryPoint: route.entryPoint });

  // --- the loop ----------------------------------------------------------
  const userTurn: MessageParam = {
    role: 'user',
    content: [
      {
        type: 'text',
        text: userContext({ now: now(), orgName: input.orgName, role: input.role, userLabel: input.userLabel, timeZone: input.timeZone ?? DEFAULT_TIME_ZONE }),
      },
      { type: 'text', text: input.question },
    ],
  };
  const turns: Array<{ param: MessageParam; message?: Anthropic.Beta.BetaMessage; cost?: CallCost }> = [
    { param: userTurn },
  ];
  // Sorted by name, so the cached prefix is identical from call to call.
  const tools = toolsFor(input.role, input.plan);
  let followups: string[] = [];
  let shownText = false;
  let rounds = 0;
  let stopReason = 'end_turn';
  let last: Anthropic.Beta.BetaMessage | undefined;

  try {
    for (;;) {
      const params = buildParams(route, tools, [...history, ...turns.map((t) => t.param)]);
      const stream = deps.client.stream(params, { signal: deps.signal });
      // A fresh filter per call: the marker only ever ends the final answer.
      const filter = new FollowupsFilter();
      // Text from an earlier call in this question (a note before a lookup)
      // gets a paragraph break before this call's text, not a run-on join.
      let gap = shownText ? '\n\n' : '';
      const show = (t: string) => {
        if (!t) return;
        emit({ type: 'text', delta: gap + t });
        gap = '';
        shownText = true;
      };
      stream.on('text', (delta) => show(filter.push(delta)));
      const message = await stream.finalMessage();
      last = message;
      const rest = filter.finish();
      show(rest.text);
      if (rest.followups.length > 0) followups = rest.followups;

      const cost = costOfCall(message.model, message.usage);
      if (cost.unpricedModels.length > 0) {
        deps.log?.warn({ models: cost.unpricedModels }, 'quinn: model has no price; charged at the top rate');
      }
      turns.push({ param: { role: 'assistant', content: message.content }, message, cost });

      // stop_reason first, content second.
      stopReason = message.stop_reason ?? 'end_turn';
      if (stopReason === 'refusal') {
        emit({ type: 'text', delta: REFUSAL_TEXT });
        closeOpenToolUses(message, turns, 'Not run: the answer was declined.');
        break;
      }
      if (stopReason === 'max_tokens') {
        // A tool input cut off mid-way may still parse: never run it.
        closeOpenToolUses(message, turns, 'Not run: the request was cut off.');
        break;
      }
      const calls = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
      if (stopReason !== 'tool_use') break;

      if (rounds >= MAX_TOOL_ROUNDS) {
        stopReason = 'tool_round_limit';
        closeOpenToolUses(message, turns, 'Not run: Quinn reached its lookup limit for one question.');
        emit({ type: 'text', delta: ROUND_LIMIT_TEXT });
        break;
      }
      rounds++;

      const results = await Promise.all(calls.map((call) => runTool(call, input, emit)));
      turns.push({ param: { role: 'user', content: results } });
    }
  } catch (err) {
    // Stopped by the person (or the browser went away) vs a real failure: the
    // usage report counts them apart.
    const stopped = deps.signal?.aborted === true;
    await releaseHold(s, holdId, stopped ? 'stopped' : 'error');
    if (stopped) {
      deps.log?.warn({ conversationId, questionId }, 'quinn: question stopped; nothing charged');
    } else {
      deps.log?.error({ err, conversationId, questionId }, 'quinn: question failed; nothing charged');
    }
    emit({
      type: 'error',
      code: 'quinn_unavailable',
      explanation: "Quinn couldn't answer just now. You weren't charged. Try again in a minute.",
    });
    return { ok: false, code: 'quinn_unavailable' };
  }

  // --- store and charge --------------------------------------------------
  const calls = turns.filter((t) => t.message);
  const totalMicros = calls.reduce((sum, t) => sum + t.cost!.costMicros, 0);
  const credits = creditsForCost(totalMicros);
  const servedModel = last!.model;

  const messageId = await withTransaction(s, async (tx) => {
    let finalId = '';
    for (const t of turns) {
      const m = t.message;
      const { id } = await appendQuinnMessage(tx, {
        conversationId,
        questionId,
        role: t.param.role as 'user' | 'assistant',
        content: t.param.content as unknown[],
        ...(m && t.cost
          ? {
              model: m.model,
              stopReason: m.stop_reason,
              inputTokens: t.cost.tokens.input,
              outputTokens: t.cost.tokens.output,
              cacheReadTokens: t.cost.tokens.cacheRead,
              cacheWriteTokens: t.cost.tokens.cacheWrite,
              costMicros: t.cost.costMicros,
              meta: { entryPoint: route.entryPoint, effort: route.effort, requestedModel: route.model },
            }
          : {}),
      });
      if (m) finalId = id;
    }
    await setQuinnMessageCredits(tx, finalId, credits);
    await settleHold(tx, {
      holdId,
      credits,
      messageId: finalId,
      model: servedModel,
      route: route.entryPoint,
      modelCalls: calls.length,
      costMicros: totalMicros,
      stopReason,
      onBehalfOfUserId: input.userId ?? undefined,
    });
    return finalId;
  });

  const balance = await creditBalance(s);
  // After the charge, so chips never show under an answer that failed. A
  // refused or cut-off answer gets none.
  if (followups.length > 0 && stopReason !== 'refusal' && stopReason !== 'max_tokens') {
    emit({ type: 'followups', suggestions: followups });
  }
  emit({
    type: 'done',
    messageId,
    conversationId,
    stopReason,
    credits,
    creditsAvailable: balance.available,
  });
  return { ok: true, conversationId, messageId, stopReason, credits };
}

/** Run one requested tool, emitting status, and return its `tool_result`. */
async function runTool(
  call: Anthropic.Beta.BetaToolUseBlock,
  input: AskQuinnInput,
  emit: (event: QuinnEvent) => void,
): Promise<ToolResult> {
  const label = getSkill(call.name)?.status ?? 'Working…';
  emit({ type: 'tool_status', toolUseId: call.id, tool: call.name, label, state: 'running' });
  const result = await runSkill(
    call.name,
    { scope: input.scope, role: input.role, plan: input.plan, timeZone: input.timeZone ?? DEFAULT_TIME_ZONE },
    call.input,
  );
  emit({ type: 'tool_status', toolUseId: call.id, tool: call.name, label, state: result.ok ? 'done' : 'error' });
  const card = result.ok ? cardFor(call.name, result.output) : null;
  if (card) emit({ type: 'card', toolUseId: call.id, card });
  return result.ok
    ? { type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(result.output) }
    : { type: 'tool_result', tool_use_id: call.id, content: result.message, is_error: true };
}

/**
 * Answer any `tool_use` blocks we are not going to run, so the stored
 * history stays valid: the API rejects a `tool_use` with no `tool_result`
 * in the next user turn.
 */
function closeOpenToolUses(
  message: Anthropic.Beta.BetaMessage,
  turns: Array<{ param: MessageParam }>,
  reason: string,
): void {
  const open = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
  if (open.length === 0) return;
  turns.push({
    param: {
      role: 'user',
      content: open.map((b) => ({ type: 'tool_result' as const, tool_use_id: b.id, content: reason, is_error: true })),
    },
  });
}
