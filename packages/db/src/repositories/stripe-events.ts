import type { Database } from '../client.ts';
import { stripeEvents } from '../schema/stripe.ts';

/**
 * Record a Stripe event as handled. False if it already was.
 *
 * Call inside the transaction that applies the event: a concurrent delivery of
 * the same event waits on the primary key until that transaction ends.
 */
export async function claimStripeEvent(db: Database, eventId: string, type: string): Promise<boolean> {
  const rows = await db
    .insert(stripeEvents)
    .values({ eventId, type })
    .onConflictDoNothing()
    .returning({ eventId: stripeEvents.eventId });
  return rows.length > 0;
}
