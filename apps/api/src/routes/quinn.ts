/**
 * Quinn's HTTP surface. QUINN_BUILD_PLAN.md 1.1.
 *
 * Registered only when `QUINN_ENABLED=true`. Office roles only (owner,
 * dispatcher, accountant), the same gate as `insights.ts`: a driver login
 * stays out until there are driver-scoped skills.
 *
 *   POST /v1/quinn/messages                 ask; streams SSE (see `quinn/events.ts`)
 *   GET  /v1/quinn/balance                  the balance chip
 *   GET  /v1/quinn/conversations/:id        a conversation's visible history
 *   POST /v1/quinn/messages/:id/feedback    thumbs up / down on an answer
 *   GET  /v1/quinn/nudges                   up to 3 suggestions; free (1.6)
 *   POST /v1/quinn/nudges/:id/dismiss       hide one for this person
 *   POST /v1/quinn/nudges/:id/snooze        hide one for 3 days
 *
 * The POST validates, authenticates and checks the conversation before the
 * stream opens, so those failures are ordinary JSON errors. Once the stream
 * is open, every outcome is an SSE event, including "out of credits".
 */

import {
  creditBalance,
  getOrg,
  getQuinnConversation,
  latestPlanLot,
  hideNudge,
  listQuinnMessages,
  quinnUserTimeZone,
  setQuinnMessageFeedback,
} from '@haulq/db';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { HttpError, requireRole, requireScope } from '../plugins/request-context.ts';
import { sseFrame, type QuinnEvent } from '../quinn/events.ts';
import { cardFor, type QuinnCard } from '../quinn/cards.ts';
import { stripFollowups } from '../quinn/followups.ts';
import { askQuinn, ConversationNotFoundError } from '../quinn/loop.ts';
import { nudgesFor, SNOOZE_DAYS } from '../quinn/nudges.ts';
import { ENTRY_POINTS } from '../quinn/router.ts';
import type { Plan, Role } from '../quinn/skills/types.ts';

/** Plan credits a month (HaulQ_AI_Assistant_Scope.docx), for an org with no plan grant yet. */
const DEFAULT_MONTHLY_CREDITS: Record<Plan, number> = { carrier: 500, fleet: 2000 };

const AskSchema = z.object({
  question: z.string().trim().min(1).max(4000),
  entryPoint: z.enum(ENTRY_POINTS).default('chat'),
  conversationId: z.string().uuid().nullish(),
});

const IdParams = z.object({ id: z.string().uuid() });

const NudgeParams = z.object({ id: z.string().regex(/^[a-z_]+:[0-9a-f-]{36}$/) });

const FeedbackSchema = z.object({
  feedback: z.union([z.literal(1), z.literal(-1), z.null()]),
  note: z.string().max(2000).optional(),
});

/** Scope plus the facts every Quinn route needs, or a 403. */
async function quinnCaller(request: FastifyRequest) {
  const s = await requireScope(request);
  requireRole(request, 'owner', 'dispatcher', 'accountant');
  // Kept to some orgs (QUINN_ORGS): to everyone else, Quinn is switched off.
  const only = request.server.env.QUINN_ORGS;
  if (only && !only.has(s.ctx.orgId.toLowerCase())) {
    throw new HttpError(404, 'not_found', 'Quinn is not available on this account.');
  }
  const actor = s.ctx.actor;
  if (actor.type !== 'user') {
    throw new HttpError(403, 'forbidden', 'Quinn answers people, not other automations.');
  }
  return { s, actor, role: request.auth!.role as Role };
}

/** The visible text of a stored turn: text blocks only. */
function visibleText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is { type: 'text'; text: string } => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('');
}

export async function quinnRoutes(app: FastifyInstance) {
  const server = app.withTypeProvider<ZodTypeProvider>();

  server.post(
    '/v1/quinn/messages',
    {
      schema: {
        tags: ['Quinn'],
        summary: 'Ask Quinn. Streams server-sent events: conversation, text, tool_status, then done or error.',
        body: AskSchema,
      },
    },
    async (request, reply) => {
      const { s, actor, role } = await quinnCaller(request);
      const body = request.body;
      const org = await getOrg(s);
      const plan: Plan = org?.plan ?? 'carrier';

      if (body.conversationId) {
        const conv = await getQuinnConversation(s, body.conversationId);
        if (!conv || conv.userId !== actor.id) {
          throw new HttpError(404, 'not_found', 'That Quinn conversation is not in this account.');
        }
      }

      // Hijack: from here we write the SSE stream ourselves. Headers set by
      // plugins (CORS) live on `reply` and are copied across.
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        ...(reply.getHeaders() as Record<string, string>),
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });

      // The browser going away is a dropped stream: abort the model call,
      // which releases the hold and charges nothing.
      const abort = new AbortController();
      raw.on('close', () => {
        if (!raw.writableFinished) abort.abort();
      });
      const emit = (e: QuinnEvent) => {
        if (!raw.destroyed) raw.write(sseFrame(e));
      };

      try {
        await askQuinn(
          {
            scope: s,
            role,
            plan,
            userId: actor.id,
            userLabel: actor.email ?? null,
            orgName: org?.name ?? 'this carrier',
            entryPoint: body.entryPoint,
            question: body.question,
            conversationId: body.conversationId ?? null,
            timeZone: await quinnUserTimeZone(s, actor.id),
          },
          {
            client: app.quinnClient!,
            dailyCap: app.env.QUINN_DAILY_CREDITS_PER_ORG,
            signal: abort.signal,
            log: {
              warn: (o, m) => request.log.warn(o, m),
              error: (o, m) => request.log.error(o, m),
            },
          },
          emit,
        );
      } catch (err) {
        // ConversationNotFoundError can't happen here (checked above) but the
        // stream is open, so report anything as an event.
        if (!(err instanceof ConversationNotFoundError)) request.log.error({ err }, 'quinn: unhandled error');
        emit({ type: 'error', code: 'quinn_unavailable', explanation: "Quinn couldn't answer just now. You weren't charged." });
      } finally {
        raw.end();
      }
    },
  );

  server.get(
    '/v1/quinn/balance',
    { schema: { tags: ['Quinn'], summary: 'Quinn credit balance' } },
    async (request) => {
      const { s } = await quinnCaller(request);
      const [balance, planLot, org] = await Promise.all([creditBalance(s), latestPlanLot(s), getOrg(s)]);
      return {
        ...balance,
        planCredits: planLot?.granted ?? DEFAULT_MONTHLY_CREDITS[org?.plan ?? 'carrier'],
        refreshesAt: planLot?.expiresAt?.toISOString() ?? null,
      };
    },
  );

  server.get(
    '/v1/quinn/conversations/:id',
    { schema: { tags: ['Quinn'], summary: "A conversation's questions and answers", params: IdParams } },
    async (request) => {
      const { s, actor } = await quinnCaller(request);
      const conv = await getQuinnConversation(s, request.params.id);
      if (!conv || conv.userId !== actor.id) {
        throw new HttpError(404, 'not_found', 'That Quinn conversation is not in this account.');
      }
      const rows = await listQuinnMessages(s, conv.id);
      // One entry per question: the question text, the answer text from
      // every model call joined (tool rounds in between are hidden), and the
      // answer cards rebuilt from the stored tool results, as streamed.
      type Turn = { question: string; answer: string; cards: QuinnCard[]; messageId: string | null; credits: number | null; feedback: number | null; createdAt: string };
      const byQuestion = new Map<string, Turn>();
      const toolNames = new Map<string, string>();
      for (const r of rows) {
        let q = byQuestion.get(r.questionId);
        if (!q) {
          // The first row of a question is the user turn: [context, question].
          const blocks = Array.isArray(r.content) ? (r.content as Array<{ text?: string }>) : [];
          q = { question: blocks[blocks.length - 1]?.text ?? '', answer: '', cards: [], messageId: null, credits: null, feedback: null, createdAt: r.createdAt.toISOString() };
          byQuestion.set(r.questionId, q);
          continue;
        }
        const blocks = Array.isArray(r.content) ? (r.content as Array<Record<string, unknown>>) : [];
        if (r.role === 'user') {
          for (const b of blocks) {
            if (b['type'] !== 'tool_result' || b['is_error'] || typeof b['content'] !== 'string') continue;
            const name = toolNames.get(String(b['tool_use_id']));
            let output: unknown;
            try {
              output = JSON.parse(b['content']);
            } catch {
              continue;
            }
            const card = name ? cardFor(name, output) : null;
            if (card) q.cards = [...q.cards.filter((c) => c.source !== card.source), card];
          }
          continue;
        }
        if (r.role === 'assistant') {
          for (const b of blocks) if (b['type'] === 'tool_use') toolNames.set(String(b['id']), String(b['name']));
          const text = stripFollowups(visibleText(r.content));
          // The same gap the live stream puts between model calls.
          if (text) q.answer += (q.answer ? '\n\n' : '') + text;
          q.messageId = r.id;
          q.credits = r.credits;
          q.feedback = r.feedback;
        }
      }
      return { conversation: { id: conv.id, title: conv.title, entryPoint: conv.entryPoint }, turns: [...byQuestion.values()] };
    },
  );

  server.post(
    '/v1/quinn/messages/:id/feedback',
    { schema: { tags: ['Quinn'], summary: 'Thumbs up or down on an answer', params: IdParams, body: FeedbackSchema } },
    async (request, reply) => {
      const { s } = await quinnCaller(request);
      const ok = await setQuinnMessageFeedback(s, request.params.id, request.body.feedback, request.body.note);
      if (!ok) throw new HttpError(404, 'not_found', 'That Quinn answer is not in this account.');
      return reply.code(204).send();
    },
  );

  // Nudges are rules, not a model (quinn/nudges.ts): no credit check, no charge.
  server.get(
    '/v1/quinn/nudges',
    { schema: { tags: ['Quinn'], summary: "Quinn's suggestions for this person. Free." } },
    async (request) => {
      const { s, actor } = await quinnCaller(request);
      return { items: await nudgesFor(s, actor.id) };
    },
  );

  for (const [verb, snoozeDays] of [['dismiss', null], ['snooze', SNOOZE_DAYS]] as const) {
    server.post(
      `/v1/quinn/nudges/:id/${verb}`,
      { schema: { tags: ['Quinn'], summary: `${verb} a suggestion for this person`, params: NudgeParams } },
      async (request, reply) => {
        const { s, actor } = await quinnCaller(request);
        await hideNudge(s, { userId: actor.id, nudgeId: request.params.id, snoozeDays });
        return reply.code(204).send();
      },
    );
  }
}
