/**
 * Every read skill, against a real database. QUINN_BUILD_PLAN.md 1.2:
 * three tests per skill, through `runSkill` (the path the loop takes):
 *
 *  1. Org isolation. Org A is the Phase 0 sample carrier; org B is a small
 *     carrier whose only load is also reference 1001 and whose broker shares
 *     no name with A's. Each skill runs in both orgs; neither output may carry
 *     an id or a broker name from the other org.
 *  2. Role denial. A driver is refused (`forbidden`), without the skill running.
 *  3. Output shape. The fields the model is told it gets, with the right types.
 *
 * Seeds the sample org (about 20 s) and removes it afterwards, like the seed's
 * own test. Skips without DATABASE_URL.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  addTestDocument,
  closeDatabase,
  createDatabase,
  createLoad,
  createTestOrg,
  createTestUser,
  destroyTestOrg,
  destroyTestUser,
  generateInvoice,
  listDocuments,
  listInvoices,
  listLoads,
  sendInvoice,
  testScope,
  updateLoadStatus,
  type Database,
  type Scope,
} from '@haulq/db';
import { removeQuinnSample, SAMPLE_BROKERS, seedQuinnSample } from '@haulq/db/quinn-sample';
import { runSkill, SKILLS, type SkillResult } from './registry.ts';
import type { Plan } from './types.ts';

const url = process.env['DATABASE_URL'];
const suite = url ? describe : describe.skip;

const B_BROKER = 'Isolation Check Freight';

let db: Database;
let a: Scope;
let b: Scope;
let bUserId: string;
let bOrgId: string;
/** Ids and names that belong to each org. */
const markers = { a: new Set<string>(), b: new Set<string>() };

/** One input per skill, aimed at data that exists in org A and (by reference) in B. */
const INPUTS: Record<string, unknown> = {
  broker_check: { broker: SAMPLE_BROKERS[0]!.name },
  get_load: { load: '1001' },
  detention_now: {},
  insights_summary: { period: 'last_365_days' },
  invoice_charges: { period: 'last_365_days' },
  list_drivers: {},
  list_documents: { load: null, kind: null, status: null, unattached: null, limit: 50 },
  list_invoices: { status: null, load: null, limit: 50, cursor: null },
  list_loads: { status: null, search: null, limit: 50, cursor: null },
  load_margin: { load: '1001' },
  payment_performance: { period: 'last_365_days' },
  payments_received: { period: 'last_365_days' },
  receivables_aging: {},
  revenue_by: { by: 'broker', period: 'last_365_days', limit: 50 },
};

/** B's broker isn't a sample broker, so broker_check in B looks up its own. */
const B_INPUTS: Record<string, unknown> = { ...INPUTS, broker_check: { broker: B_BROKER } };

async function run(name: string, s: Scope, plan: Plan, input: unknown, role: 'owner' | 'driver' = 'owner') {
  return runSkill(name, { scope: s, role, plan }, input);
}

function assertNoneOf(result: SkillResult, foreign: Set<string>, label: string) {
  const text = JSON.stringify(result);
  for (const m of foreign) assert.ok(!text.includes(m), `${label} leaked ${m}`);
}

async function collectMarkers(s: Scope, into: Set<string>) {
  const loads = await listLoads(s, { limit: 200 });
  for (const l of loads.items) {
    into.add(l.id);
    if (l.brokerId) into.add(l.brokerId);
    if (l.brokerName) into.add(l.brokerName);
  }
  for (const i of (await listInvoices(s, { limit: 200 })).items) into.add(i.id);
  for (const d of (await listDocuments(s, { limit: 200 })).items) into.add(d.id);
}

suite('quinn read skills', () => {
  before(async () => {
    db = createDatabase({ url: url!, max: 4 });
    const sample = await seedQuinnSample(db);
    a = testScope(db, sample.orgId, { type: 'user', id: sample.ownerUserId });

    bOrgId = (await createTestOrg(db, 'Isolation Carrier')).id;
    bUserId = (await createTestUser(db)).id;
    b = testScope(db, bOrgId, { type: 'user', id: bUserId });
    const load = await createLoad(b, {
      source: 'csv_import',
      brokerName: B_BROKER,
      rate: { amount: 123_400, currency: 'USD' },
      expectedLoadedMiles: 400,
      expectedDeadheadMiles: 20,
      stops: [
        { type: 'pickup', city: 'Topeka', state: 'KS' },
        { type: 'delivery', city: 'Omaha', state: 'NE' },
      ],
    });
    await updateLoadStatus(b, load.id, { status: 'delivered', occurredAt: new Date(Date.now() - 20 * 86_400_000).toISOString() });
    const invoice = await generateInvoice(b, {
      loadId: load.id,
      lineItems: [{ code: 'linehaul', description: 'Linehaul', amountCents: 123_400 }],
      dueAt: new Date(Date.now() - 5 * 86_400_000).toISOString(),
    });
    await sendInvoice(b, invoice.id);
    await addTestDocument(db, { orgId: bOrgId, loadId: load.id, kind: 'pod' });

    await collectMarkers(a, markers.a);
    await collectMarkers(b, markers.b);
    assert.ok(markers.a.size > 50 && markers.b.size >= 4, 'fixtures seeded');
  });

  after(async () => {
    await removeQuinnSample(db);
    await destroyTestOrg(db, bOrgId);
    await destroyTestUser(db, bUserId);
    await closeDatabase(db);
  });

  for (const skill of SKILLS) {
    describe(skill.name, () => {
      it('stays inside its own org', async () => {
        const inA = await run(skill.name, a, 'fleet', INPUTS[skill.name]);
        const inB = await run(skill.name, b, 'carrier', B_INPUTS[skill.name]);
        assert.ok(inA.ok, `${skill.name} in A: ${JSON.stringify(inA)}`);
        assertNoneOf(inA, markers.b, `${skill.name} in org A`);
        assertNoneOf(inB, markers.a, `${skill.name} in org B`);
        // A's broker, asked for from org B, is not found rather than leaked.
        if (skill.name === 'broker_check') {
          const probe = await run(skill.name, b, 'carrier', INPUTS[skill.name]);
          assert.equal(probe.ok, false);
        }
      });

      it('refuses a driver', async () => {
        const result = await run(skill.name, a, 'fleet', INPUTS[skill.name], 'driver');
        assert.deepEqual(result.ok ? 'ran' : result.code, 'forbidden');
      });

      it('returns the documented shape', async () => {
        const result = await run(skill.name, a, 'fleet', INPUTS[skill.name]);
        assert.ok(result.ok, JSON.stringify(result));
        SHAPES[skill.name]!(result.output as never);
      });
    });
  }
});

const isNumOrNull = (v: unknown) => v === null || typeof v === 'number';

const SHAPES: Record<string, (o: Record<string, any>) => void> = {
  broker_check(o) {
    assert.equal(o.broker.name, SAMPLE_BROKERS[0]!.name);
    assert.equal(typeof o.broker.mcNumber, 'string');
    assert.ok(o.latestAuthorityCheck === null || typeof o.latestAuthorityCheck.operatingStatus === 'string');
  },
  get_load(o) {
    assert.equal(o.reference, 1001);
    assert.equal(typeof o.status, 'string');
    assert.ok(Array.isArray(o.stops) && o.stops.length >= 2);
    assert.ok(isNumOrNull(o.rateUsd));
  },
  detention_now(o) {
    // The sample has load 1057 sitting at its second stop past free time.
    const d = o.inDetention.find((x: { loadReference: number }) => x.loadReference === 1057);
    assert.ok(d, 'load 1057 is in detention');
    assert.ok(d.minutesIntoDetention > 0);
    assert.match(d.arrivedAt, / C[SD]T$/, 'times are local, not UTC');
  },
  insights_summary(o) {
    assert.equal(o.period, 'the last 365 days');
    assert.ok(o.loadCount > 0);
    assert.equal(typeof o.revenueUsd, 'number');
    assert.ok(isNumOrNull(o.revenuePerTotalMileUsd));
  },
  invoice_charges(o) {
    const det = o.charges.find((c: { code: string }) => c.code === 'detention');
    assert.ok(det && det.totalUsd > 0 && det.loadReferences.length > 0, 'detention billed shows up');
  },
  list_drivers(o) {
    assert.ok(o.drivers.length > 0);
    assert.equal(typeof o.drivers[0].medicalCardDaysLeft, 'number');
    const days = o.drivers.map((d: { medicalCardDaysLeft: number | null; cdlDaysLeft: number | null }) =>
      Math.min(d.medicalCardDaysLeft ?? Infinity, d.cdlDaysLeft ?? Infinity));
    assert.deepEqual(days, [...days].sort((a, b) => a - b), 'soonest expiring first');
  },
  list_documents(o) {
    assert.ok(o.documents.length > 0);
    assert.equal(typeof o.documents[0].kind, 'string');
    assert.equal(typeof o.more, 'boolean');
  },
  list_invoices(o) {
    assert.ok(o.invoices.length > 0);
    const i = o.invoices[0];
    assert.equal(typeof i.reference, 'number');
    assert.equal(typeof i.totalUsd, 'number');
    assert.ok(o.invoices.some((x: { daysPastDue: number | null }) => typeof x.daysPastDue === 'number'));
    assert.equal(typeof i.loadReference, 'number', 'load reference, not only an id');
    // Invoice 26 is the sample's partial payment: $150 still owed.
    const short = o.invoices.find((x: { reference: number }) => x.reference === 26);
    if (short) assert.ok(short.paidSoFarUsd > 0 && short.balanceUsd === 150);
  },
  list_loads(o) {
    assert.equal(o.loads.length, 50);
    assert.equal(typeof o.nextCursor, 'string');
    assert.equal(typeof o.loads[0].origin, 'string');
  },
  load_margin(o) {
    assert.equal(o.reference, 1001);
    assert.ok(o.basis === 'actual' || o.basis === 'expected');
    assert.ok(isNumOrNull(o.revenuePerTotalMileUsd));
  },
  payment_performance(o) {
    assert.ok(o.paidInvoiceCount > 0);
    assert.equal(typeof o.avgDaysToPayment, 'number');
  },
  payments_received(o) {
    assert.ok(o.paymentCount > 0);
    assert.equal(typeof o.totalReceivedUsd, 'number');
    assert.equal(typeof o.payments[0].invoiceReference, 'number');
  },
  receivables_aging(o) {
    assert.equal(o.buckets.length, 5);
    assert.equal(typeof o.stillOwedUsd, 'number');
    assert.ok(o.partialPaymentsReceivedUsd > 0, 'the sample has a partial payment');
    assert.equal(o.stillOwedUsd, Math.round((o.invoiceTotalsUsd - o.partialPaymentsReceivedUsd) * 100) / 100);
    // The sample's four past-due invoices: $2,250 billed, $225 paid on invoice 26.
    assert.deepEqual(o.pastDue, { invoices: 4, invoiceTotalUsd: 2250, stillOwedUsd: 2025 });
    assert.deepEqual(o.notYetDue, { invoices: 9, invoiceTotalUsd: 5025, stillOwedUsd: 5025 });
    // Per broker, largest balance first, adding back up to the totals above.
    const sum = (k: string) => Math.round(o.byBroker.reduce((t: number, b: Record<string, number>) => t + b[k]!, 0) * 100) / 100;
    assert.equal(sum('invoices'), 13);
    assert.equal(sum('stillOwedUsd'), o.stillOwedUsd);
    assert.equal(sum('pastDueStillOwedUsd'), 2025);
    const bluestem = o.byBroker[0];
    assert.equal(bluestem.broker, 'Bluestem Transport Solutions');
    assert.deepEqual([bluestem.invoices, bluestem.pastDueInvoices, bluestem.pastDueStillOwedUsd], [4, 2, 1525]);
    assert.match(bluestem.nextDueDate, /^\d{4}-\d{2}-\d{2}$/);
  },
  revenue_by(o) {
    assert.equal(o.groupedBy, 'broker');
    assert.ok(o.rows.length >= 5);
    assert.equal(typeof o.rows[0].label, 'string');
  },
};
