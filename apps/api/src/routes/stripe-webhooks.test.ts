/**
 * Quinn 1.4: credit pack checkout, and what Stripe events do to credits.
 *
 * Real signature checking, no network. Skips without DATABASE_URL.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import {
  addTestMembership,
  auditCreditLots,
  closeDatabase,
  createDatabase,
  createTestOrg,
  createTestUser,
  creditBalance,
  creditLedgerForTest,
  destroyTestOrg,
  destroyTestUser,
  getTestOrgEntitlements,
  scope,
  setTestOrgStatus,
  type Database,
} from '@haulq/db';
import type { FastifyInstance } from 'fastify';
import Stripe from 'stripe';
import type { BillingClient } from '../billing/stripe.ts';
import { loadEnv } from '../env.ts';
import { buildServer } from '../server.ts';

const url = process.env['DATABASE_URL'];
const suite = url ? describe : describe.skip;

const SECRET = 'whsec_test_credit_webhooks';
const created: Stripe.Checkout.SessionCreateParams[] = [];
const fakeBilling = {
  client: {
    // Signature code runs for real; it never calls Stripe.
    webhooks: new Stripe('sk_test_not_a_real_key').webhooks,
    checkout: {
      sessions: {
        create: async (params: Stripe.Checkout.SessionCreateParams) => {
          created.push(params);
          return { url: 'https://checkout.stripe.test/session' };
        },
      },
    },
  },
  priceIds: {
    carrier: 'price_core',
    fleetPlatform: 'price_platform',
    fleetPerTruck: 'price_truck',
    creditPacks: { 10: 'price_pack10', 25: 'price_pack25' },
  },
} as unknown as BillingClient;

const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);

suite('stripe credits', () => {
  let db: Database;
  let app: FastifyInstance;
  const orgIds: string[] = [];
  const userIds: string[] = [];

  before(async () => {
    db = createDatabase({ url: url! });
    app = await buildServer(
      loadEnv({ ...process.env, NODE_ENV: 'test', DATABASE_URL: url!, STRIPE_WEBHOOK_SECRET: SECRET }),
      { billing: fakeBilling },
    );
  });

  after(async () => {
    await app.close();
    for (const id of orgIds) await destroyTestOrg(db, id);
    for (const id of userIds) await destroyTestUser(db, id);
    await closeDatabase(db);
  });

  async function newOrg(): Promise<string> {
    const org = await createTestOrg(db);
    orgIds.push(org.id);
    await setTestOrgStatus(db, { orgId: org.id, status: 'active' });
    return org.id;
  }

  const asScope = (orgId: string) =>
    scope(db, { orgId, actor: { type: 'system', name: 'test' }, correlationId: randomUUID() });
  const spendable = async (orgId: string) => (await creditBalance(asScope(orgId))).spendable;
  const ledger = async (orgId: string) =>
    (await creditLedgerForTest(db, orgId)).map((r) => [r.kind, r.amount]);

  async function deliver(type: string, object: unknown, id = `evt_${randomUUID()}`) {
    const payload = JSON.stringify({ id, object: 'event', type, data: { object } });
    const signature = fakeBilling.client.webhooks.generateTestHeaderString({ payload, secret: SECRET });
    return app.inject({
      method: 'POST',
      url: '/webhooks/stripe',
      headers: { 'content-type': 'application/json', 'stripe-signature': signature },
      payload,
    });
  }

  const packSession = (orgId: string, pi: string, over: Record<string, unknown> = {}) => ({
    id: `cs_${pi}`,
    payment_status: 'paid',
    payment_intent: pi,
    customer: 'cus_pack',
    client_reference_id: null,
    metadata: { kind: 'credit_pack', orgId, pack: '10', credits: '500' },
    ...over,
  });

  const line = (price: string, quantity: number, periodEnd: number, proration = false) => ({
    quantity,
    period: { start: periodEnd - 30 * DAY, end: periodEnd },
    pricing: { price_details: { price } },
    parent: { subscription_item_details: { proration } },
  });

  const invoice = (orgId: string, lines: unknown[], reason = 'subscription_cycle') => ({
    id: `in_${randomUUID()}`,
    billing_reason: reason,
    customer: 'cus_unknown_to_us',
    parent: { subscription_details: { metadata: { orgId } } },
    lines: { data: lines },
  });

  // --- packs ---------------------------------------------------------------

  it('grants a pack once, however often the event arrives', async () => {
    const orgId = await newOrg();
    const pi = `pi_${randomUUID()}`;
    const id = `evt_${randomUUID()}`;

    const first = await deliver('checkout.session.completed', packSession(orgId, pi), id);
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().handled, true);

    const replay = await deliver('checkout.session.completed', packSession(orgId, pi), id);
    assert.equal(replay.statusCode, 200);
    assert.deepEqual(replay.json(), { handled: false, reason: 'duplicate event' });

    // A different event for the same payment doesn't grant again either.
    await deliver('checkout.session.async_payment_succeeded', packSession(orgId, pi));

    assert.equal(await spendable(orgId), 500);
    assert.deepEqual(await ledger(orgId), [['grant', 500]]);
    const { nextExpiresAt } = await creditBalance(asScope(orgId));
    const days = (new Date(nextExpiresAt!).getTime() - Date.now()) / 86_400_000;
    assert.ok(days > 364 && days < 367, `expires in ${days} days`);
  });

  it('waits for a slow payment, and a failed one leaves the subscription alone', async () => {
    const orgId = await newOrg();
    const pi = `pi_${randomUUID()}`;
    const unpaid = packSession(orgId, pi, { payment_status: 'unpaid' });

    await deliver('checkout.session.completed', unpaid);
    await deliver('checkout.session.async_payment_failed', unpaid);
    assert.equal(await spendable(orgId), 0);

    // Still `active`: the credits checkout stays open to this org.
    const res = await deliver('checkout.session.async_payment_succeeded', packSession(orgId, pi));
    assert.equal(res.json().handled, true);
    assert.equal(await spendable(orgId), 500);
  });

  // --- plan credits --------------------------------------------------------

  it('expires last month and grants this month on renewal, leaving packs', async () => {
    const orgId = await newOrg();
    await deliver('checkout.session.completed', packSession(orgId, `pi_${randomUUID()}`));

    const first = invoice(orgId, [line('price_core', 1, now() + 5 * DAY)], 'subscription_create');
    await deliver('invoice.paid', first);
    assert.equal(await spendable(orgId), 1000);

    const renewal = invoice(orgId, [line('price_core', 1, now() + 35 * DAY)]);
    const id = `evt_${randomUUID()}`;
    await deliver('invoice.paid', renewal, id);
    await deliver('invoice.paid', renewal, id);
    // A late redelivery of the older invoice under a new event id.
    await deliver('invoice.paid', first);

    assert.equal(await spendable(orgId), 1000);
    assert.deepEqual(await ledger(orgId), [
      ['grant', 500],
      ['grant', 500],
      ['expire', -500],
      ['grant', 500],
    ]);
    assert.deepEqual(await auditCreditLots(asScope(orgId)), []);
  });

  it('gives Fleet 2,000 plus 250 for every truck', async () => {
    const orgId = await newOrg();
    const end = now() + 30 * DAY;
    await deliver(
      'invoice.paid',
      invoice(orgId, [line('price_platform', 1, end), line('price_truck', 4, end), line('price_truck', 9, end, true)]),
    );
    assert.equal(await spendable(orgId), 2000 + 250 * 5);
  });

  it('ignores a mid-cycle proration invoice', async () => {
    const orgId = await newOrg();
    const res = await deliver(
      'invoice.paid',
      invoice(orgId, [line('price_core', 1, now() + DAY)], 'subscription_update'),
    );
    assert.equal(res.json().handled, false);
    assert.equal(await spendable(orgId), 0);
  });

  it('forgets an event whose handling failed, so the retry works', async () => {
    const orgId = await newOrg();
    const id = `evt_${randomUUID()}`;
    const good = invoice(orgId, [line('price_core', 1, now() + DAY)]);

    const broken = await deliver('invoice.paid', { ...good, lines: null }, id);
    assert.equal(broken.statusCode, 500);

    const retry = await deliver('invoice.paid', good, id);
    assert.equal(retry.json().handled, true);
    assert.equal(await spendable(orgId), 500);
  });

  // --- refunds and disputes ------------------------------------------------

  it('removes what is left of a refunded pack', async () => {
    const orgId = await newOrg();
    const pi = `pi_${randomUUID()}`;
    await deliver('checkout.session.completed', packSession(orgId, pi));

    await deliver('charge.refunded', { id: 'ch_1', payment_intent: pi });
    await deliver('charge.refunded', { id: 'ch_1', payment_intent: pi });

    assert.equal(await spendable(orgId), 0);
    assert.deepEqual(await ledger(orgId), [
      ['grant', 500],
      ['refund', -500],
    ]);
    assert.deepEqual(await auditCreditLots(asScope(orgId)), []);
    assert.equal((await getTestOrgEntitlements(db, orgId))['paymentDisputedAt'], undefined);
  });

  it('removes a disputed pack and flags the org', async () => {
    const orgId = await newOrg();
    const pi = `pi_${randomUUID()}`;
    await deliver('checkout.session.completed', packSession(orgId, pi));

    const res = await deliver('charge.dispute.created', { id: 'dp_1', payment_intent: pi });
    assert.equal(res.json().handled, true);
    assert.deepEqual(await ledger(orgId), [
      ['grant', 500],
      ['chargeback', -500],
    ]);
    assert.ok((await getTestOrgEntitlements(db, orgId))['paymentDisputedAt']);
  });

  it('ignores a refund of something that is not a pack', async () => {
    const res = await deliver('charge.refunded', { id: 'ch_sub', payment_intent: 'pi_subscription' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().handled, false);
  });

  // --- checkout ------------------------------------------------------------

  async function checkout(orgId: string, pack: number, role: 'owner' | 'dispatcher' | 'driver' = 'owner') {
    const user = await createTestUser(db);
    userIds.push(user.id);
    await addTestMembership(db, { orgId, userId: user.id, role });
    return app.inject({
      method: 'POST',
      url: '/v1/billing/credits/checkout',
      headers: { 'x-haulq-org-id': orgId, 'x-haulq-user-id': user.id },
      payload: { pack },
    });
  }

  it('opens a payment-mode Checkout with the pack in metadata', async () => {
    const orgId = await newOrg();
    const res = await checkout(orgId, 25, 'dispatcher');
    assert.equal(res.statusCode, 200, res.body);

    const params = created.at(-1)!;
    assert.equal(params.mode, 'payment');
    assert.equal(params.client_reference_id, undefined);
    assert.deepEqual(params.line_items, [{ price: 'price_pack25', quantity: 1 }]);
    assert.deepEqual(params.metadata, { kind: 'credit_pack', orgId, pack: '25', credits: '1300' });
  });

  it('returns 503 for a pack with no Price, 400 for a pack that does not exist, 403 for a driver', async () => {
    const orgId = await newOrg();
    assert.equal((await checkout(orgId, 50)).statusCode, 503);
    assert.equal((await checkout(orgId, 20)).statusCode, 400);
    assert.equal((await checkout(orgId, 10, 'driver')).statusCode, 403);
  });
});
