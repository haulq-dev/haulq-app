/**
 * Quinn: credits and conversations. QUINN_BUILD_PLAN.md, module 1.3.
 *
 * Credits are **lots, not a running balance**. Each grant (a month of plan
 * credits, a purchased pack, a comp adjustment) is one `credit_lots` row with
 * its own expiry. A charge spends plan lots first, then packs by earliest
 * expiry, under `SELECT ... FOR UPDATE` on the org's lots, so two tabs asking
 * at once can't spend the same credit twice.
 *
 * `credit_ledger` is the bank statement: append-only, signed amounts, one row
 * per lot touched. A trigger in `sql/post/0900_credit_ledger_append_only.sql`
 * refuses UPDATE and DELETE, like `event_log`. Fixes are new rows. The
 * invariant every test checks: for each lot, the sum of its ledger rows equals
 * its `remaining`.
 *
 * 1 credit = 1 cent of AI cost, sold at 2 cents. Amounts here are whole
 * credits, never dollars, so nothing here is "money" under `_shared.ts` rule 2.
 */

import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { pk } from './_shared.ts';
import { orgs, users } from './tenancy.ts';

/** One grant of credits. `remaining` only ever goes down, except through a ledger row. */
export const creditLots = pgTable(
  'credit_lots',
  {
    id: pk(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'restrict' }),
    /** 'plan' | 'pack' | 'adjustment'. Plan lots are spent first. */
    source: text('source').notNull(),
    granted: integer('granted').notNull(),
    remaining: integer('remaining').notNull(),
    /** Null never expires (adjustments, by default). */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    /** Stripe checkout session / invoice id that paid for it, when one did. */
    stripeRef: text('stripe_ref'),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (t) => [
    index('credit_lots_org_idx').on(t.orgId, t.expiresAt),
    check('credit_lots_source_ck', sql`${t.source} in ('plan', 'pack', 'adjustment')`),
    check('credit_lots_amounts_ck', sql`${t.granted} > 0 and ${t.remaining} between 0 and ${t.granted}`),
  ],
);

/**
 * The append-only statement. Signed: grants are positive, usage negative.
 *
 * Every foreign key is `on delete restrict`: removing a lot or a message out
 * from under its ledger rows is exactly the edit the trigger exists to stop.
 * Test teardown goes through `purgeAppendOnlyForOrg` in `testing.ts`.
 */
export const creditLedger = pgTable(
  'credit_ledger',
  {
    seq: bigserial('seq', { mode: 'bigint' }).primaryKey(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'restrict' }),
    lotId: uuid('lot_id').references(() => creditLots.id, { onDelete: 'restrict' }),
    /** 'grant' | 'expire' | 'usage' | 'refund' | 'chargeback' | 'adjustment'. */
    kind: text('kind').notNull(),
    amount: integer('amount').notNull(),
    /** The Quinn answer this usage paid for. */
    messageId: uuid('message_id').references(() => quinnMessages.id, { onDelete: 'restrict' }),
    holdId: uuid('hold_id').references(() => creditHolds.id, { onDelete: 'restrict' }),
    /** Stripe event id, for 1.4's webhook rows. */
    stripeEventId: text('stripe_event_id'),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (t) => [
    index('credit_ledger_org_idx').on(t.orgId, t.createdAt),
    index('credit_ledger_lot_idx').on(t.lotId),
    check(
      'credit_ledger_kind_ck',
      sql`${t.kind} in ('grant', 'expire', 'usage', 'refund', 'chargeback', 'adjustment')`,
    ),
    check('credit_ledger_amount_ck', sql`${t.amount} <> 0`),
  ],
);

/**
 * One row per question in flight. A question starts only if spendable credits
 * minus active holds cover the route's cap (Haiku 5, Sonnet 25, Opus 100).
 * Settled when the question is charged, released on error, or released by the
 * sweeper after 10 minutes if the process died.
 */
export const creditHolds = pgTable(
  'credit_holds',
  {
    id: pk(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    credits: integer('credits').notNull(),
    /** 'active' | 'settled' | 'released'. */
    status: text('status').notNull().default('active'),
    /** The router's entry point, e.g. 'chat'. For the admin cost view. */
    route: text('route').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    releasedReason: text('released_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (t) => [
    index('credit_holds_active_idx').on(t.orgId).where(sql`status = 'active'`),
    index('credit_holds_stale_idx').on(t.createdAt).where(sql`status = 'active'`),
    check('credit_holds_status_ck', sql`${t.status} in ('active', 'settled', 'released')`),
    check('credit_holds_credits_ck', sql`${t.credits} > 0`),
  ],
);

export const quinnConversations = pgTable(
  'quinn_conversations',
  {
    id: pk(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    /** The entry point that opened it. Later turns may route differently. */
    entryPoint: text('entry_point').notNull(),
    title: text('title'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (t) => [index('quinn_conversations_org_user_idx').on(t.orgId, t.userId, t.updatedAt)],
);

/**
 * Every turn sent to or received from the model, in order.
 *
 * `content` is the exact `content` array: the user's text blocks, the
 * `tool_result` blocks we sent, or the assistant's blocks as the API returned
 * them, thinking blocks included. They go back to the API unchanged on later
 * turns. Editing or stripping thinking blocks breaks preserved thinking.
 *
 * Token counts are per model call (assistant rows only). `credits` is set on
 * the last assistant row of a question: the question is charged once, on the
 * cost of all its calls.
 */
export const quinnMessages = pgTable(
  'quinn_messages',
  {
    id: pk(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => quinnConversations.id, { onDelete: 'cascade' }),
    /** Insertion order. Timestamps can tie inside one question. */
    seq: bigserial('seq', { mode: 'bigint' }).notNull(),
    /** Groups the rows of one question (the user turn, every model call, every tool result). */
    questionId: uuid('question_id').notNull(),
    role: text('role').notNull(),
    content: jsonb('content').notNull(),
    model: text('model'),
    stopReason: text('stop_reason'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    cacheReadTokens: integer('cache_read_tokens'),
    cacheWriteTokens: integer('cache_write_tokens'),
    /** This call's cost in millionths of a dollar. What Anthropic charged us, by our price table. */
    costMicros: bigint('cost_micros', { mode: 'number' }),
    credits: integer('credits'),
    /** 1 thumbs up, -1 thumbs down. */
    feedback: smallint('feedback'),
    feedbackNote: text('feedback_note'),
    meta: jsonb('meta').notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (t) => [
    index('quinn_messages_conversation_idx').on(t.orgId, t.conversationId, t.seq),
    index('quinn_messages_org_created_idx').on(t.orgId, t.createdAt),
    check('quinn_messages_role_ck', sql`${t.role} in ('user', 'assistant')`),
    check('quinn_messages_feedback_ck', sql`${t.feedback} is null or ${t.feedback} in (-1, 1)`),
  ],
);

/**
 * A person dismissing or snoozing a Quinn nudge (1.6). Nudges themselves are
 * never stored: `quinn/nudges.ts` recomputes them from live data, so this only
 * remembers which ids to hide. A UI preference, not a business record.
 */
export const quinnNudgeDismissals = pgTable(
  'quinn_nudge_dismissals',
  {
    id: pk(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    nudgeId: text('nudge_id').notNull(),
    /** Null: dismissed for good. A time: "Not now", hidden until then. */
    snoozedUntil: timestamp('snoozed_until', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (t) => [unique('quinn_nudge_dismissals_key').on(t.orgId, t.userId, t.nudgeId)],
);
