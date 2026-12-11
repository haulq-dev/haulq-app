#!/usr/bin/env node
/**
 * One-off, for switching Quinn on: give every paying org this month's plan
 * credits now, instead of waiting for its next renewal invoice.
 *
 *   pnpm --filter @haulq/api quinn:backfill-credits            # dry run: prints, writes nothing
 *   pnpm --filter @haulq/api quinn:backfill-credits --apply    # grants
 *
 * Plan credits normally arrive with Stripe's `invoice.paid` at a new billing
 * period (billing/credit-webhooks.ts). Orgs that paid before Quinn existed
 * have none until their next renewal. For each active org this finds its
 * latest paid plan invoice in Stripe and runs it through the webhook's own
 * `grantPlanFromInvoice`, so the credits, the expiry (period end plus a day)
 * and the lot's `stripeRef` are exactly what the webhook would have written.
 *
 * Safe to run twice: a lot already granted from that invoice is skipped, and
 * the next renewal replaces the lot as usual. The dry run takes the same path
 * inside a transaction and rolls it back.
 *
 * Needs the production env (DATABASE_URL, STRIPE_SECRET_KEY, the plan price
 * ids): run it in the Render Shell. Orgs that are active without a Stripe
 * subscription are listed, not granted.
 */

import { closeDatabase, createDatabase, getOrg, listDigestOrgs, scope, type Database } from '@haulq/db';
import { randomUUID } from 'node:crypto';
import type Stripe from 'stripe';
import { grantPlanFromInvoice } from '../billing/credit-webhooks.ts';
import { loadEnv } from '../env.ts';
import { buildBilling } from '../runtime.ts';

const PLAN_REASONS = new Set(['subscription_create', 'subscription_cycle']);

class DryRun extends Error {}

const quietLog = {
  info: () => {},
  warn: (o: unknown, m?: string) => console.warn(`  warn: ${m}`, o),
  error: (o: unknown, m?: string) => console.error(`  error: ${m}`, o),
};

async function latestPlanInvoice(stripe: Stripe, subscriptionId: string): Promise<Stripe.Invoice | undefined> {
  const list = await stripe.invoices.list({ subscription: subscriptionId, status: 'paid', limit: 12 });
  // Newest first. A plan change mid-period bills `subscription_update`; the
  // month's credits hang off the last create or cycle invoice.
  return list.data.find((i) => PLAN_REASONS.has(i.billing_reason ?? ''));
}

async function main() {
  const apply = process.argv.includes('--apply');
  const env = loadEnv();
  const billing = buildBilling(env, { info: () => {}, warn: () => {}, error: () => {} });
  if (!billing) throw new Error('Stripe is not configured (STRIPE_SECRET_KEY, STRIPE_PRICE_CARRIER_MONTHLY).');
  const db = createDatabase({ url: env.DATABASE_URL, max: 2 });

  const granted: string[] = [];
  const skipped: string[] = [];
  const noSubscription: string[] = [];
  try {
    for (const { id, name } of await listDigestOrgs(db)) {
      const org = await getOrg(scope(db, { orgId: id, actor: { type: 'system', name: 'quinn-backfill' }, correlationId: randomUUID() }));
      const label = `${name} (${id})`;
      if (!org?.stripeSubscriptionId) {
        noSubscription.push(label);
        continue;
      }
      let invoice: Stripe.Invoice | undefined;
      try {
        invoice = await latestPlanInvoice(billing.client, org.stripeSubscriptionId);
      } catch (err) {
        // A subscription this Stripe account doesn't know, such as a test-mode
        // id left on an org from before the live keys: list it, carry on.
        if ((err as { code?: string }).code !== 'resource_missing') throw err;
        skipped.push(`${label}: subscription ${org.stripeSubscriptionId} not found in this Stripe account`);
        continue;
      }
      if (!invoice) {
        skipped.push(`${label}: no paid plan invoice found`);
        continue;
      }
      try {
        await db.transaction(async (tx) => {
          const result = await grantPlanFromInvoice(
            tx as unknown as Database,
            billing,
            `backfill:${invoice.id}`,
            invoice,
            quietLog as never,
          );
          if (!result.handled) {
            skipped.push(`${label}: ${result.reason}`);
            return;
          }
          granted.push(`${label}: from invoice ${invoice.id}`);
          if (!apply) throw new DryRun();
        });
      } catch (err) {
        if (!(err instanceof DryRun)) throw err;
      }
    }
  } finally {
    await closeDatabase(db);
  }

  console.log(`${apply ? 'Granted' : 'Would grant'} plan credits to ${granted.length} org(s):`);
  for (const g of granted) console.log(`  ${g}`);
  if (skipped.length) {
    console.log(`Skipped ${skipped.length}:`);
    for (const s of skipped) console.log(`  ${s}`);
  }
  if (noSubscription.length) {
    console.log(`Active with no Stripe subscription, not granted (${noSubscription.length}):`);
    for (const n of noSubscription) console.log(`  ${n}`);
  }
  if (!apply) console.log('\nDry run: nothing was written. Run again with --apply to grant.');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
