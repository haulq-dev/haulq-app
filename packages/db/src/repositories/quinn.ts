/**
 * Quinn conversations and messages. QUINN_BUILD_PLAN.md 1.1 and 1.3.
 *
 * Content is stored exactly as sent to or returned by the model and read back
 * unchanged, so a later turn replays history byte for byte. That keeps the
 * prompt cache warm and keeps preserved thinking valid. Nothing here edits a
 * stored `content`.
 */

import { and, asc, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { Scope } from '../context.ts';
import { creditLots, quinnConversations, quinnMessages, quinnNudgeDismissals } from '../schema/quinn.ts';
import { users } from '../schema/tenancy.ts';

export type QuinnConversation = typeof quinnConversations.$inferSelect;
export type QuinnMessage = typeof quinnMessages.$inferSelect;

export async function createQuinnConversation(
  s: Scope,
  input: { userId: string | null; entryPoint: string; title?: string | undefined },
): Promise<QuinnConversation> {
  const [row] = await s.db
    .insert(quinnConversations)
    .values({
      orgId: s.ctx.orgId,
      userId: input.userId,
      entryPoint: input.entryPoint,
      title: input.title ?? null,
    })
    .returning();
  if (!row) throw new Error('quinn_conversations insert returned nothing');
  return row;
}

/** Org-scoped. A conversation from another org reads as missing. */
export async function getQuinnConversation(s: Scope, id: string): Promise<QuinnConversation | undefined> {
  const [row] = await s.db
    .select()
    .from(quinnConversations)
    .where(and(eq(quinnConversations.orgId, s.ctx.orgId), eq(quinnConversations.id, id)));
  return row;
}

export async function listQuinnConversations(
  s: Scope,
  q: { userId: string; limit?: number | undefined },
): Promise<QuinnConversation[]> {
  return s.db
    .select()
    .from(quinnConversations)
    .where(and(eq(quinnConversations.orgId, s.ctx.orgId), eq(quinnConversations.userId, q.userId)))
    .orderBy(desc(quinnConversations.updatedAt))
    .limit(Math.min(q.limit ?? 20, 100));
}

/** Every stored turn, oldest first. */
export async function listQuinnMessages(s: Scope, conversationId: string): Promise<QuinnMessage[]> {
  return s.db
    .select()
    .from(quinnMessages)
    .where(and(eq(quinnMessages.orgId, s.ctx.orgId), eq(quinnMessages.conversationId, conversationId)))
    .orderBy(asc(quinnMessages.seq));
}

export interface AppendQuinnMessageInput {
  conversationId: string;
  questionId: string;
  role: 'user' | 'assistant';
  /** The exact content array. Stored as JSONB and returned unchanged. */
  content: unknown[];
  model?: string | undefined;
  stopReason?: string | null | undefined;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  cacheReadTokens?: number | undefined;
  cacheWriteTokens?: number | undefined;
  costMicros?: number | undefined;
  meta?: Record<string, unknown> | undefined;
}

export async function appendQuinnMessage(s: Scope, input: AppendQuinnMessageInput): Promise<{ id: string }> {
  const [row] = await s.db
    .insert(quinnMessages)
    .values({
      orgId: s.ctx.orgId,
      conversationId: input.conversationId,
      questionId: input.questionId,
      role: input.role,
      content: input.content,
      model: input.model ?? null,
      stopReason: input.stopReason ?? null,
      inputTokens: input.inputTokens ?? null,
      outputTokens: input.outputTokens ?? null,
      cacheReadTokens: input.cacheReadTokens ?? null,
      cacheWriteTokens: input.cacheWriteTokens ?? null,
      costMicros: input.costMicros ?? null,
      meta: input.meta ?? {},
    })
    .returning({ id: quinnMessages.id });
  if (!row) throw new Error('quinn_messages insert returned nothing');
  await s.db
    .update(quinnConversations)
    .set({ updatedAt: sql`now()` })
    .where(and(eq(quinnConversations.orgId, s.ctx.orgId), eq(quinnConversations.id, input.conversationId)));
  return row;
}

/** The credits a question was charged, on its final assistant row. */
export async function setQuinnMessageCredits(s: Scope, messageId: string, credits: number): Promise<void> {
  await s.db
    .update(quinnMessages)
    .set({ credits })
    .where(and(eq(quinnMessages.orgId, s.ctx.orgId), eq(quinnMessages.id, messageId)));
}

/** Thumbs up (1) or down (-1) on an answer. Returns false if the message isn't this org's assistant message. */
export async function setQuinnMessageFeedback(
  s: Scope,
  messageId: string,
  feedback: 1 | -1 | null,
  note?: string | undefined,
): Promise<boolean> {
  const rows = await s.db
    .update(quinnMessages)
    .set({ feedback, feedbackNote: note ?? null })
    .where(
      and(
        eq(quinnMessages.orgId, s.ctx.orgId),
        eq(quinnMessages.id, messageId),
        eq(quinnMessages.role, 'assistant'),
      ),
    )
    .returning({ id: quinnMessages.id });
  return rows.length > 0;
}

/**
 * The most recent month of plan credits, used or not: its size is what the
 * low-balance warning measures against, and its expiry is when credits
 * refresh. Undefined for an org that has never had a plan grant.
 */
export async function latestPlanLot(s: Scope): Promise<{ granted: number; expiresAt: Date | null } | undefined> {
  const [row] = await s.db
    .select({ granted: creditLots.granted, expiresAt: creditLots.expiresAt })
    .from(creditLots)
    .where(and(eq(creditLots.orgId, s.ctx.orgId), eq(creditLots.source, 'plan')))
    .orderBy(desc(creditLots.createdAt))
    .limit(1);
  return row;
}

// ---------------------------------------------------------------------------
// Nudge dismissals (1.6)
// ---------------------------------------------------------------------------

/** The nudge ids this person has dismissed, or snoozed and not yet woken. */
export async function listHiddenNudgeIds(s: Scope, userId: string): Promise<Set<string>> {
  const rows = await s.db
    .select({ nudgeId: quinnNudgeDismissals.nudgeId })
    .from(quinnNudgeDismissals)
    .where(
      and(
        eq(quinnNudgeDismissals.orgId, s.ctx.orgId),
        eq(quinnNudgeDismissals.userId, userId),
        or(isNull(quinnNudgeDismissals.snoozedUntil), gt(quinnNudgeDismissals.snoozedUntil, sql`now()`)),
      ),
    );
  return new Set(rows.map((r) => r.nudgeId));
}

/** Hide a nudge for one person: for good (`snoozeDays` null) or for some days. */
export async function hideNudge(
  s: Scope,
  input: { userId: string; nudgeId: string; snoozeDays: number | null },
): Promise<void> {
  const snoozedUntil =
    input.snoozeDays === null ? null : new Date(Date.now() + input.snoozeDays * 86_400_000);
  await s.db
    .insert(quinnNudgeDismissals)
    .values({ orgId: s.ctx.orgId, userId: input.userId, nudgeId: input.nudgeId, snoozedUntil })
    .onConflictDoUpdate({
      target: [quinnNudgeDismissals.orgId, quinnNudgeDismissals.userId, quinnNudgeDismissals.nudgeId],
      set: { snoozedUntil },
    });
}

/** The asking user's IANA time zone, for Quinn's dates and "last month". Null when unknown. */
export async function quinnUserTimeZone(s: Scope, userId: string): Promise<string | null> {
  const [row] = await s.db.select({ tz: users.timezone }).from(users).where(eq(users.id, userId));
  return row?.tz ?? null;
}
