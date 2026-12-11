/**
 * Stripe Billing.
 *
 * Deliberately narrow: creating a Checkout Session for the Carrier Core plan,
 * and turning a webhook event into the status/plan writes `routes/webhooks.ts`
 * makes to `orgs` (`activateSubscriptionForOrg`, `applySubscriptionUpdate` in
 * `repositories/orgs.ts`). Everything else — dunning, invoice PDFs, proration
 * on an upgrade — is Stripe's own Checkout and Customer Portal, not
 * reimplemented here.
 *
 * `orgs.status` is the access gate the web app reads (`Shell.tsx`), and it
 * already had the right shape for this before Billing existed — `trialing`,
 * `active`, `past_due`, `paused`, `cancelled` — so subscription state maps
 * onto it directly rather than growing a parallel `subscriptionStatus`
 * column. `trialing` here means "no subscription yet", not a free trial:
 * `createOrg` sets it and nothing currently moves an org off it except this
 * webhook.
 */

import Stripe from 'stripe';

export type PlanKey = 'carrier' | 'fleet';

/**
 * What `runtime.ts`'s `buildBilling` decorates the app with.
 *
 * Fleet's two prices are optional independently of `carrier` — Core has to
 * be configured for `billing` to exist at all (see `buildBilling`'s gate),
 * but a deployment can run with only Core self-serve and Fleet still
 * unpriced. `routes/billing.ts` 503s a Fleet checkout specifically when
 * either is missing, rather than making the whole billing surface wait on
 * both.
 */
export interface BillingClient {
  client: Stripe;
  priceIds: {
    carrier: string;
    fleetPlatform?: string | undefined;
    fleetPerTruck?: string | undefined;
    creditPacks?: Partial<Record<CreditPack, string | undefined>> | undefined;
  };
}

/** Quinn credit packs: price in dollars, and the credits it buys. */
export const CREDIT_PACKS = { 10: 500, 25: 1300, 50: 2750 } as const;
export type CreditPack = keyof typeof CREDIT_PACKS;

/** Thrown when the requested pack's Price isn't configured. */
export class CreditPackNotConfiguredError extends Error {}

/**
 * A one-time Checkout Session for a credit pack.
 *
 * No `client_reference_id` on purpose: that is how the webhook recognizes a
 * subscription checkout. For packs the webhook reads `metadata` instead.
 */
export async function createCreditPackCheckoutSession(
  billing: BillingClient,
  input: {
    orgId: string;
    contactEmail: string;
    stripeCustomerId: string | null;
    pack: CreditPack;
    successUrl: string;
    cancelUrl: string;
  },
): Promise<Stripe.Checkout.Session> {
  const price = billing.priceIds.creditPacks?.[input.pack];
  if (!price) {
    throw new CreditPackNotConfiguredError(`STRIPE_PRICE_CREDITS_${input.pack} not set`);
  }
  return billing.client.checkout.sessions.create({
    mode: 'payment',
    ...(input.stripeCustomerId
      ? { customer: input.stripeCustomerId }
      : { customer_email: input.contactEmail }),
    line_items: [{ price, quantity: 1 }],
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    metadata: {
      kind: 'credit_pack',
      orgId: input.orgId,
      pack: String(input.pack),
      credits: String(CREDIT_PACKS[input.pack]),
    },
  });
}

/**
 * One instance per process, built from validated env — never the deprecated
 * `stripe.api_key = ...` global pattern.
 */
export function buildStripeClient(secretKey: string): Stripe {
  return new Stripe(secretKey);
}

export interface CreateCheckoutSessionInput {
  orgId: string;
  contactEmail: string;
  /** Existing Stripe Customer, if this org has checked out before (e.g. a card declined). */
  stripeCustomerId: string | null;
  plan: PlanKey;
  /** Required for `plan: 'fleet'` only — the per-truck line item's quantity. Ignored for `carrier`. */
  truckCount?: number | undefined;
  successUrl: string;
  cancelUrl: string;
}

/** Thrown by `createCheckoutSession` when `plan: 'fleet'` is requested but Fleet's prices aren't configured. */
export class FleetNotConfiguredError extends Error {}

/** Trucks Fleet's platform fee covers before the per-truck price applies. */
export const FLEET_INCLUDED_TRUCKS = 1;

function lineItemsFor(
  billing: BillingClient,
  input: CreateCheckoutSessionInput,
): Stripe.Checkout.SessionCreateParams.LineItem[] {
  if (input.plan === 'carrier') {
    return [{ price: billing.priceIds.carrier, quantity: 1 }];
  }

  if (!billing.priceIds.fleetPlatform || !billing.priceIds.fleetPerTruck) {
    throw new FleetNotConfiguredError('STRIPE_PRICE_FLEET_PLATFORM_MONTHLY / _PER_TRUCK_MONTHLY not set');
  }
  // `routes/billing.ts` already validates this before calling in — checked
  // again here so the type this function returns is honest, not because
  // this call site is expected to be the one that catches a bad request.
  if (input.truckCount === undefined) {
    throw new Error('truckCount is required for plan: fleet');
  }
  // Two line items on one subscription, not one Price with `quantity`
  // covering both — the platform fee is flat regardless of fleet size, the
  // per-truck fee is not. See docs/stripe-catalog.md. The platform fee
  // includes the first truck, so the per-truck line counts the trucks after
  // it, and a one-truck fleet has no per-truck line at all.
  const additionalTrucks = input.truckCount - FLEET_INCLUDED_TRUCKS;
  return [
    { price: billing.priceIds.fleetPlatform, quantity: 1 },
    ...(additionalTrucks > 0 ? [{ price: billing.priceIds.fleetPerTruck, quantity: additionalTrucks }] : []),
  ];
}

/**
 * A subscription Checkout Session for the given plan.
 *
 * `client_reference_id` carries the org id so the webhook can find its way
 * back to a HaulQ tenant with nothing but the Stripe objects the event
 * itself contains. No `payment_method_types` — see the security-review skill
 * note: omitting it lets Stripe pick eligible methods dynamically instead of
 * locking the checkout to cards only.
 */
export async function createCheckoutSession(
  billing: BillingClient,
  input: CreateCheckoutSessionInput,
): Promise<Stripe.Checkout.Session> {
  return billing.client.checkout.sessions.create({
    mode: 'subscription',
    client_reference_id: input.orgId,
    ...(input.stripeCustomerId
      ? { customer: input.stripeCustomerId }
      : { customer_email: input.contactEmail }),
    line_items: lineItemsFor(billing, input),
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    metadata: { orgId: input.orgId, plan: input.plan },
    subscription_data: { metadata: { orgId: input.orgId, plan: input.plan } },
  });
}

/** The plan a Checkout Session or Subscription's metadata says it's for — both are set by `createCheckoutSession` above. Falls back to `carrier` for a row from before Fleet existed, or metadata that's missing entirely. */
export function planFromMetadata(metadata: Stripe.Metadata | null | undefined): PlanKey {
  return metadata?.['plan'] === 'fleet' ? 'fleet' : 'carrier';
}

export class NoStripeCustomerError extends Error {}

/**
 * A Billing Portal session — card on file, invoice history, cancellation.
 * Not plan switching: Fleet's two-line-item subscription doesn't map onto
 * the Portal's own "change plan" UI cleanly, and Checkout already owns
 * that flow (`PlansScreen.tsx`) — same split a reference implementation in
 * another project already settled on, portal for what Stripe's hosted page
 * still does well, in-app buttons for the rest.
 */
export async function createPortalSession(
  billing: BillingClient,
  input: { stripeCustomerId: string | null; returnUrl: string },
): Promise<Stripe.BillingPortal.Session> {
  if (!input.stripeCustomerId) {
    throw new NoStripeCustomerError('org has no Stripe customer yet — nothing to manage until Checkout completes once');
  }
  return billing.client.billingPortal.sessions.create({
    customer: input.stripeCustomerId,
    return_url: input.returnUrl,
  });
}

export class WebhookSignatureError extends Error {}

/** Verifies the `stripe-signature` header over the raw request body. */
export function constructWebhookEvent(
  stripe: Stripe,
  body: Buffer,
  signatureHeader: string | undefined,
  webhookSecret: string,
): Stripe.Event {
  if (!signatureHeader) {
    throw new WebhookSignatureError('missing stripe-signature header');
  }
  try {
    return stripe.webhooks.constructEvent(body, signatureHeader, webhookSecret);
  } catch (err) {
    throw new WebhookSignatureError(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Stripe's own subscription statuses, collapsed onto `orgs.status`.
 *
 * `incomplete`/`incomplete_expired` (first payment never succeeded) and
 * `unpaid` (final retry failed, no automatic cancellation configured) both
 * read as `past_due` here — HaulQ has no product distinction between "never
 * paid" and "stopped paying," only between paid and not.
 */
export function mapSubscriptionStatus(
  status: Stripe.Subscription.Status,
): 'trialing' | 'active' | 'past_due' | 'paused' | 'cancelled' {
  switch (status) {
    case 'active':
    case 'trialing':
      return 'active';
    case 'past_due':
    case 'unpaid':
    case 'incomplete':
    case 'incomplete_expired':
      return 'past_due';
    case 'paused':
      return 'paused';
    case 'canceled':
      return 'cancelled';
    default:
      return 'past_due';
  }
}
