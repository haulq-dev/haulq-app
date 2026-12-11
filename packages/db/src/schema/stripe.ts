/**
 * Stripe webhook idempotency (QUINN_BUILD_PLAN.md, module 1.4).
 *
 * One row per Stripe event the webhook has finished handling. The insert is the
 * first thing the handler does, in the same transaction as the event's effects,
 * so a redelivered event is a no-op and a failed one rolls back and is retried.
 * Not org-scoped: the row is written before we know whose event it is.
 */

import { sql } from 'drizzle-orm';
import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';

export const stripeEvents = pgTable('stripe_events', {
  eventId: text('event_id').primaryKey(),
  type: text('type').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().default(sql`now()`),
});
