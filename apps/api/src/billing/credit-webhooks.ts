/**
 * What Stripe events do to Quinn credits (QUINN_BUILD_PLAN.md, module 1.4).
 *
 * Every function here runs inside the transaction that claimed the event in
 * `routes/webhooks.ts`, so a throw rolls back both and Stripe retries.
 */

import { randomUUID } from 'node:crypto';
import {
  expireLot,
  findCreditLotByStripeRef,
  flagOrgForDispute,
  getOrg,
  getOrgByStripeCustomerId,
  grantCredits,
  lockPlanLots,
  revokeLot,
  scope,
  type Database,
  type Scope,
} from '@haulq/db';
import type { FastifyBaseLogger } from 'fastify';
import type Stripe from 'stripe';
import { FLEET_INCLUDED_TRUCKS, type BillingClient, type PlanKey } from './stripe.ts';

export const CORE_PLAN_CREDITS = 500;
export const FLEET_BASE_CREDITS = 2000;
export const FLEET_CREDITS_PER_TRUCK = 250;

/** A plan lot outlives its period by a day, so a renewal invoice that runs late leaves no gap. */
const PLAN_GRACE_MS = 86_400_000;

type Result = { handled: boolean; reason?: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function stripeScope(db: Database, orgId: string): Scope {
  return scope(db, {
    orgId,
    actor: { type: 'integration', provider: 'stripe-webhook' },
    correlationId: randomUUID(),
  });
}

function idOf(ref: string | { id?: string } | null | undefined): string | undefined {
  return typeof ref === 'string' ? ref : ref?.id;
}

export function isCreditPackSession(session: Stripe.Checkout.Session): boolean {
  return session.metadata?.['kind'] === 'credit_pack';
}

/**
 * A paid pack: one lot, good for 12 months. `stripeRef` is the PaymentIntent,
 * which is what refunds and disputes carry.
 */
export async function grantPackFromSession(
  db: Database,
  eventId: string,
  session: Stripe.Checkout.Session,
  log: FastifyBaseLogger,
): Promise<Result> {
  if (session.payment_status !== 'paid') return { handled: false, reason: 'payment pending' };

  const orgId = session.metadata?.['orgId'] ?? '';
  const credits = Number(session.metadata?.['credits']);
  const ref = idOf(session.payment_intent) ?? session.id;
  const s = stripeScope(db, orgId);
  if (!UUID.test(orgId) || !Number.isInteger(credits) || credits <= 0 || !(await getOrg(s))) {
    log.warn({ sessionId: session.id, orgId }, 'credit pack checkout with unusable metadata');
    return { handled: false, reason: 'bad metadata' };
  }
  if (await findCreditLotByStripeRef(db, 'pack', ref)) return { handled: false, reason: 'already granted' };

  const expiresAt = new Date();
  expiresAt.setUTCFullYear(expiresAt.getUTCFullYear() + 1);
  await grantCredits(s, {
    source: 'pack',
    credits,
    expiresAt,
    stripeRef: ref,
    stripeEventId: eventId,
    note: `$${session.metadata?.['pack']} credit pack`,
  });
  return { handled: true };
}

/** The price on an invoice line. Older webhook API versions send `price`, newer ones `pricing`. */
function linePrice(line: Stripe.InvoiceLineItem): string | undefined {
  const legacy = (line as unknown as { price?: { id: string } | null }).price;
  return idOf(line.pricing?.price_details?.price) ?? legacy?.id;
}

function isProration(line: Stripe.InvoiceLineItem): boolean {
  const legacy = (line as unknown as { proration?: boolean }).proration;
  return line.parent?.subscription_item_details?.proration ?? legacy ?? false;
}

/** Which plan the invoice bills and the month's credits. Undefined if it isn't a HaulQ plan. */
export function planCredits(
  billing: BillingClient,
  lines: Stripe.InvoiceLineItem[],
): { plan: PlanKey; credits: number; periodEnd: number } | undefined {
  const { carrier, fleetPlatform, fleetPerTruck } = billing.priceIds;
  const full = lines.filter((line) => !isProration(line));
  const withPrice = (price: string | undefined) =>
    price ? full.filter((line) => linePrice(line) === price) : [];

  const platform = withPrice(fleetPlatform);
  const perTruck = withPrice(fleetPerTruck);
  const core = withPrice(carrier);
  const planLines = [...platform, ...perTruck, ...core];
  if (planLines.length === 0) return undefined;
  const periodEnd = Math.max(...planLines.map((line) => line.period.end));

  if (platform.length === 0 && perTruck.length === 0) {
    return { plan: 'carrier', credits: CORE_PLAN_CREDITS, periodEnd };
  }
  // Every truck counts, the one the platform fee includes too.
  const trucks = FLEET_INCLUDED_TRUCKS + perTruck.reduce((sum, line) => sum + (line.quantity ?? 0), 0);
  return { plan: 'fleet', credits: FLEET_BASE_CREDITS + FLEET_CREDITS_PER_TRUCK * trucks, periodEnd };
}

/**
 * A paid subscription month: expire the last plan lot, grant this one.
 *
 * Only the first invoice and renewals count. A mid-cycle proration invoice
 * (a truck added) must not reset the month's credits.
 */
export async function grantPlanFromInvoice(
  db: Database,
  billing: BillingClient,
  eventId: string,
  invoice: Stripe.Invoice,
  log: FastifyBaseLogger,
): Promise<Result> {
  if (invoice.billing_reason !== 'subscription_create' && invoice.billing_reason !== 'subscription_cycle') {
    return { handled: false, reason: 'not a new billing period' };
  }

  // The metadata `createCheckoutSession` put on the subscription comes first:
  // the first invoice can arrive before checkout has attached the customer id.
  const metaOrgId = invoice.parent?.subscription_details?.metadata?.['orgId'];
  const customerId = idOf(invoice.customer);
  let orgId = metaOrgId && UUID.test(metaOrgId) ? metaOrgId : undefined;
  if (orgId && !(await getOrg(stripeScope(db, orgId)))) orgId = undefined;
  if (!orgId && customerId) orgId = (await getOrgByStripeCustomerId(db, customerId))?.id;
  if (!orgId) {
    log.warn({ invoiceId: invoice.id, stripeCustomerId: customerId }, 'stripe invoice for unknown org');
    return { handled: false, reason: 'unknown org' };
  }

  const month = planCredits(billing, invoice.lines.data);
  if (!month) {
    log.warn({ invoiceId: invoice.id, orgId }, 'stripe invoice with no known plan price');
    return { handled: false, reason: 'no plan price' };
  }

  const s = stripeScope(db, orgId);
  const lots = await lockPlanLots(s);
  const expiresAt = new Date(month.periodEnd * 1000 + PLAN_GRACE_MS);
  // Same invoice again, or an older invoice delivered after a newer one.
  if (lots.some((lot) => lot.stripeRef === invoice.id || (lot.expiresAt && lot.expiresAt > expiresAt))) {
    return { handled: false, reason: 'already granted' };
  }

  for (const lot of lots) {
    await expireLot(s, { lotId: lot.id, stripeEventId: eventId, note: 'plan renewal' });
  }
  await grantCredits(s, {
    source: 'plan',
    credits: month.credits,
    expiresAt,
    stripeRef: invoice.id,
    stripeEventId: eventId,
    note: `${month.plan === 'fleet' ? 'Fleet' : 'Core'} plan month`,
  });
  return { handled: true };
}

/**
 * A refunded or disputed pack: remove what is left of its lot. A dispute also
 * flags the org. Charges that didn't buy a pack (subscriptions) are ignored.
 */
export async function revokePackLot(
  db: Database,
  eventId: string,
  paymentIntent: string | Stripe.PaymentIntent | null,
  why: { reason: 'refund' } | { reason: 'chargeback'; disputeId: string },
): Promise<Result> {
  const ref = idOf(paymentIntent);
  const lot = ref ? await findCreditLotByStripeRef(db, 'pack', ref) : undefined;
  if (!lot) return { handled: false, reason: 'not a credit pack' };

  const s = stripeScope(db, lot.orgId);
  await revokeLot(s, { lotId: lot.id, reason: why.reason, stripeEventId: eventId });
  if (why.reason === 'chargeback') await flagOrgForDispute(s, why.disputeId);
  return { handled: true };
}
