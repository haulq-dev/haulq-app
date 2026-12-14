#!/usr/bin/env node
/**
 * Seed "Sample Trucking Co.", the fake carrier Quinn is built and demoed on.
 *
 * QUINN_BUILD_PLAN.md, Phase 0. The same data feeds three things: the
 * 50-question cost test (`apps/api/src/quinn/eval/questions.json`), the
 * nudge engine (section 1.6), and the marketing demo org. So the data is
 * built to trip every nudge rule in the 1.6 table:
 *
 *   - delivered 7+ days ago with no invoice   (actionQueue().deliveredNotInvoiced)
 *   - invoices past due                        (actionQueue().overdueInvoices)
 *   - a delivered load with no POD             (listDocuments)
 *   - a broker who pays much slower than the rest (paid invoices, per broker)
 *   - a broker with open loads whose authority changed (recordScheduledVerification)
 *   - a stop running into detention right now  (findDetentionCandidates)
 *
 * **Idempotent.** Every run deletes the org (found by its fixed slug) and
 * builds it again, so re-running is the demo reset. Every date is relative
 * to the moment the seed runs, so "delivered 8 days ago" stays true after a
 * reset. Calendar answers ("last month") can still move between runs; that is
 * what `apps/api/src/quinn/eval/recompute-answers.ts` is for.
 *
 * **Local only.** The CLI refuses any DATABASE_URL that is not loopback, using
 * the same check as the test suites. The root `.env` holds production's URL,
 * and the package script for this does not load it.
 *
 *   docker compose -f docker-compose.test.yml up -d --wait
 *   export DATABASE_URL=postgres://haulq:haulq@localhost:5434/haulq
 *   pnpm db:migrate
 *   pnpm --filter @haulq/db seed:quinn-sample
 *
 * Writes go through the repository functions with a `system` actor. The few
 * direct updates are timestamps (no repository function backdates anything,
 * same reason `testing.ts` has its `...ForTest` helpers) and broker contact
 * details that only the UI's future broker editor would set. The event log
 * rows are all stamped with the time of the run: `event_log` is append-only.
 * Document rows point at storage keys with no bytes behind them, so opening
 * one in the app shows a missing file.
 */

import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { and, eq, sql } from 'drizzle-orm';
import { closeDatabase, createDatabase, type Database } from '../client.ts';
import type { Actor, Scope } from '../context.ts';
import { scope } from '../context.ts';
import { brokers } from '../schema/brokers.ts';
import { loads } from '../schema/loads.ts';
import { invoices } from '../schema/pay.ts';
import { orgs } from '../schema/tenancy.ts';
import { brokerVerifications } from '../schema/verify.ts';
import { updateBrokerDocket } from '../repositories/brokers.ts';
import { createDocument, recordValidation } from '../repositories/documents.ts';
import { createDriver } from '../repositories/drivers.ts';
import { upsertUserFromIdentity } from '../repositories/identity.ts';
import { createLoad, updateLoadStatus, type StopInput } from '../repositories/loads.ts';
import { createOrg, saveOperatingFacts } from '../repositories/orgs.ts';
import { generateInvoice, recordPayment, sendInvoice } from '../repositories/pay.ts';
import { recordStopCheckinAsDriver } from '../repositories/track.ts';
import { createTruck } from '../repositories/trucks.ts';
import { recordScheduledVerification, recordVerification } from '../repositories/verify.ts';
import { purgeAppendOnlyForOrg } from '../testing.ts';

export const QUINN_SAMPLE_SLUG = 'sample-trucking-co';
export const QUINN_SAMPLE_NAME = 'Sample Trucking Co.';
export const QUINN_SAMPLE_OWNER = {
  externalAuthId: 'seed_quinn_sample_owner',
  email: 'owner@sample-trucking.example',
  fullName: 'Dana Reyes',
};
/** Load references start here, so the demo reads "Load 1042", not "Load 42". */
export const QUINN_SAMPLE_FIRST_REFERENCE = 1001;

const ACTOR: Actor = { type: 'system', name: 'seed-quinn-sample' };
const DAY = 86_400_000;
const HOUR = 3_600_000;

// ---------------------------------------------------------------------------
// The carrier's world
// ---------------------------------------------------------------------------

interface BrokerSpec {
  key: string;
  name: string;
  mc: string;
  dot: string;
  email: string;
  termsDays: number;
  /** How many days after sending they usually pay. Bluestem is the slow one. */
  payDays: number;
  /** Their typical linehaul, cents per loaded mile. */
  rpmCents: number;
}

export const SAMPLE_BROKERS: readonly BrokerSpec[] = [
  { key: 'summit', name: 'Summit Freight Logistics', mc: '781204', dot: '2894410', email: 'ap@summitfreight.example', termsDays: 30, payDays: 24, rpmCents: 245 },
  { key: 'prairie', name: 'Prairie Lane Brokerage', mc: '655310', dot: '2411873', email: 'billing@prairielane.example', termsDays: 30, payDays: 27, rpmCents: 232 },
  { key: 'bluestem', name: 'Bluestem Transport Solutions', mc: '903117', dot: '3320546', email: 'payables@bluestem.example', termsDays: 30, payDays: 45, rpmCents: 258 },
  { key: 'heartland', name: 'Heartland Cargo Partners', mc: '540982', dot: '2107735', email: 'ap@heartlandcargo.example', termsDays: 21, payDays: 19, rpmCents: 221 },
  { key: 'redline', name: 'Redline Logistics Group', mc: '1120456', dot: '3781209', email: 'carriers@redline.example', termsDays: 30, payDays: 26, rpmCents: 238 },
  { key: 'copper', name: 'Copper State Freight', mc: '712093', dot: '2650318', email: 'ar@copperstate.example', termsDays: 30, payDays: 30, rpmCents: 214 },
];

/** The broker whose authority lapses, with open loads on the books. */
export const AUTHORITY_CHANGE_BROKER = 'Redline Logistics Group';
/** The broker who pays slowest. */
export const SLOW_BROKER = 'Bluestem Transport Solutions';

interface LaneSpec {
  key: string;
  from: { city: string; state: string; facility: string };
  to: { city: string; state: string; facility: string };
  miles: number;
  /** Cents per mile on top of the broker's typical rate. Backhauls pay less. */
  adjCents: number;
  transitHours: number;
}

const LANES: readonly LaneSpec[] = [
  { key: 'ICT-DEN', from: { city: 'Wichita', state: 'KS', facility: 'Plains Grain Co-op' }, to: { city: 'Denver', state: 'CO', facility: 'Front Range Foods DC' }, miles: 520, adjCents: 10, transitHours: 9 },
  { key: 'ICT-DFW', from: { city: 'Wichita', state: 'KS', facility: 'Air Capital Packaging' }, to: { city: 'Dallas', state: 'TX', facility: 'Trinity Retail DC' }, miles: 365, adjCents: 0, transitHours: 7 },
  { key: 'ICT-MCI', from: { city: 'Wichita', state: 'KS', facility: 'Sunflower Paper Mill' }, to: { city: 'Kansas City', state: 'MO', facility: 'Riverside Cold Storage' }, miles: 200, adjCents: 25, transitHours: 4 },
  { key: 'OKC-ICT', from: { city: 'Oklahoma City', state: 'OK', facility: 'Red Dirt Distribution' }, to: { city: 'Wichita', state: 'KS', facility: 'Kellogg Ave Warehouse' }, miles: 160, adjCents: -15, transitHours: 3 },
  { key: 'ICT-OMA', from: { city: 'Wichita', state: 'KS', facility: 'Air Capital Packaging' }, to: { city: 'Omaha', state: 'NE', facility: 'Platte Valley Grocers' }, miles: 305, adjCents: 5, transitHours: 6 },
  { key: 'TUL-ICT', from: { city: 'Tulsa', state: 'OK', facility: 'Green Country Steel' }, to: { city: 'Wichita', state: 'KS', facility: 'Kellogg Ave Warehouse' }, miles: 175, adjCents: -20, transitHours: 4 },
];

const TRUCKS = [
  { label: 'Truck 101', maxWeightLbs: 45_000 },
  { label: 'Truck 102', maxWeightLbs: 45_000 },
  { label: 'Truck 103', maxWeightLbs: 44_000 },
] as const;

const DRIVERS = [
  { fullName: 'Marcus Bell', phone: '+13165550101', cdlState: 'KS' },
  { fullName: 'Luis Ortega', phone: '+13165550102', cdlState: 'KS' },
  { fullName: 'Tanya Brooks', phone: '+13165550103', cdlState: 'OK' },
] as const;

const COMMODITIES = ['Packaged food', 'Paper products', 'Steel coils', 'Building materials', 'Canned goods', 'Auto parts'];

/** Number of delivered-and-billed loads spread over the last ~90 days. */
const HISTORY_COUNT = 52;

function rateCents(broker: BrokerSpec, lane: LaneSpec): number {
  // Rounded to the nearest $25, the way a rate con reads.
  return Math.round(((broker.rpmCents + lane.adjCents) * lane.miles) / 2500) * 2500;
}

function sha(...parts: Array<string | number>): string {
  return createHash('sha256').update(['quinn-sample', ...parts].join(':')).digest('hex');
}

function stopsFor(lane: LaneSpec, pickupAt: number): StopInput[] {
  const deliveryAt = pickupAt + lane.transitHours * HOUR;
  return [
    {
      type: 'pickup',
      city: lane.from.city,
      state: lane.from.state,
      facilityName: lane.from.facility,
      windowStart: new Date(pickupAt).toISOString(),
      windowEnd: new Date(pickupAt + 2 * HOUR).toISOString(),
    },
    {
      type: 'delivery',
      city: lane.to.city,
      state: lane.to.state,
      facilityName: lane.to.facility,
      windowStart: new Date(deliveryAt).toISOString(),
      windowEnd: new Date(deliveryAt + 2 * HOUR).toISOString(),
    },
  ];
}

// ---------------------------------------------------------------------------
// Reset
// ---------------------------------------------------------------------------

/**
 * Remove the sample org and its audit trail, if it exists. Same trigger dance
 * as `testing.ts`'s `destroyTestOrg`; only ever matches the fixed slug *and*
 * name, so it cannot reach any other carrier.
 */
export async function removeQuinnSample(db: Database): Promise<boolean> {
  const [org] = await db
    .select({ id: orgs.id })
    .from(orgs)
    .where(and(eq(orgs.slug, QUINN_SAMPLE_SLUG), eq(orgs.name, QUINN_SAMPLE_NAME)));
  if (!org) return false;

  // Event log and credit ledger, both append-only. Quinn credits arrived in 1.3.
  await purgeAppendOnlyForOrg(db, org.id);
  await db.delete(orgs).where(eq(orgs.id, org.id));
  return true;
}

// ---------------------------------------------------------------------------
// Seed
// ---------------------------------------------------------------------------

export interface QuinnSampleResult {
  orgId: string;
  ownerUserId: string;
  loadCount: number;
  /** Load references of the hand-placed loads each nudge points at. */
  refs: {
    deliveredNotInvoiced: number[];
    missingPod: number;
    detention: number;
    authorityChangeOpenLoads: number[];
  };
}

export async function seedQuinnSample(db: Database): Promise<QuinnSampleResult> {
  const now = Date.now();
  await removeQuinnSample(db);

  // --- org, owner, profile -------------------------------------------------
  const owner = await upsertUserFromIdentity(db, QUINN_SAMPLE_OWNER);
  const { org } = await createOrg(
    db,
    { actor: { type: 'user', id: owner.id, email: owner.email ?? QUINN_SAMPLE_OWNER.email } },
    { name: QUINN_SAMPLE_NAME, contactEmail: QUINN_SAMPLE_OWNER.email, contactPhone: '+13165550100', mcNumber: '1048213', usdotNumber: '3891402' },
  );
  // A fixed slug is what makes the reset find it again; `active` + `fleet` so
  // every screen (Track, Routes, detention alerts) is open in the demo. No
  // repository function sets these outside a Stripe webhook.
  await db.update(orgs).set({ slug: QUINN_SAMPLE_SLUG, status: 'active', plan: 'fleet' }).where(eq(orgs.id, org.id));

  const filled = await fillQuinnSample(db, org.id, now);
  return { ...filled, ownerUserId: owner.id };
}

/**
 * How much of each kind of work an org holds. `quinn:fill-demo` refuses any
 * org where one of these is above zero.
 */
export async function orgContentCounts(
  db: Database,
  orgId: string,
): Promise<{ loads: number; brokers: number; trucks: number; drivers: number; invoices: number }> {
  const [row] = await db.execute<{ loads: number; brokers: number; trucks: number; drivers: number; invoices: number }>(sql`
    select (select count(*) from loads where org_id = ${orgId})::int as loads,
           (select count(*) from brokers where org_id = ${orgId})::int as brokers,
           (select count(*) from trucks where org_id = ${orgId})::int as trucks,
           (select count(*) from drivers where org_id = ${orgId})::int as drivers,
           (select count(*) from invoices where org_id = ${orgId})::int as invoices`);
  return {
    loads: Number(row?.loads ?? 0),
    brokers: Number(row?.brokers ?? 0),
    trucks: Number(row?.trucks ?? 0),
    drivers: Number(row?.drivers ?? 0),
    invoices: Number(row?.invoices ?? 0),
  };
}

/**
 * Write the sample carrier's fleet, brokers, loads, invoices, payments and
 * documents into an org that already exists. `seedQuinnSample` uses it for
 * Sample Trucking Co.; `apps/api`'s `quinn:fill-demo` uses it for a live demo
 * org, which must be empty first (this numbers loads from 1001 and creates
 * brokers by name). Changes nothing about the org itself except its
 * operating costs, which the demo needs to open on Today.
 *
 * Sends nothing. Writing the sample goes through the same repositories as
 * real work, so it queues the same alerts: a broker's authority revoked
 * (email), invoices paid and drivers assigned (phone notifications), and
 * documents to read. On a live org the outbox runner would deliver them to
 * the demo's owners, so every message this fill queued is marked handled
 * before it returns. Only this fill's own (by queue position); anything
 * already waiting for the org is left alone.
 */
export async function fillQuinnSample(
  db: Database,
  orgId: string,
  now: number = Date.now(),
): Promise<Omit<QuinnSampleResult, 'ownerUserId'>> {
  const org = { id: orgId };
  await db.execute(
    sql`insert into org_counters (org_id, load_next) values (${org.id}, ${QUINN_SAMPLE_FIRST_REFERENCE})
        on conflict (org_id) do update set load_next = excluded.load_next`,
  );

  const [mark] = await db.execute<{ seq: string | null }>(sql`select max(seq)::text as seq from event_outbox`);
  const outboxBefore = mark?.seq ?? '0';

  const s: Scope = scope(db, { orgId: org.id, actor: ACTOR, correlationId: randomUUID() });
  // Fixed weekly cost too, so Setup's essentials are done and the demo opens on Today.
  await saveOperatingFacts(s, { costPerMileCents: 168, fixedWeeklyCostCents: 180_000, fuelCostPerGallonCents: 389, mpg: 7 }, { completeForScoring: false });

  // --- fleet ---------------------------------------------------------------
  const truckIds: string[] = [];
  for (const t of TRUCKS) {
    const truck = await createTruck(s, { label: t.label, equipment: 'DRY_VAN', maxWeightLbs: t.maxWeightLbs, capabilities: { liftgate: false } });
    truckIds.push(truck.id);
  }
  const driverIds: string[] = [];
  for (const [i, d] of DRIVERS.entries()) {
    const driver = await createDriver(s, {
      fullName: d.fullName,
      phone: d.phone,
      cdlState: d.cdlState,
      cdlNumber: `K0${i + 1}-58-${2210 + i}`,
      cdlExpiresAt: new Date(now + (400 + i * 200) * DAY).toISOString().slice(0, 10),
      // Tanya's medical card runs out in three weeks: a real "heads up" item.
      medicalCardExpiresAt: new Date(now + (i === 2 ? 21 : 300 + i * 40) * DAY).toISOString().slice(0, 10),
      defaultTruckId: truckIds[i],
    });
    driverIds.push(driver.id);
  }

  const brokerSpec = (key: string) => SAMPLE_BROKERS.find((b) => b.key === key)!;
  const lane = (key: string) => LANES.find((l) => l.key === key)!;

  /** Load id → timestamps to write once everything else is in place. */
  const backdate: Array<{ loadId: string; bookedAt: Date; dispatchedAt: Date | null }> = [];
  const brokerIds = new Map<string, string>();

  async function addDocs(
    loadId: string,
    reference: number,
    kinds: Array<{ kind: 'rate_confirmation' | 'bol' | 'pod'; at: number }>,
    broker: BrokerSpec,
  ) {
    for (const d of kinds) {
      const { document } = await createDocument(s, {
        storageKey: `seed/quinn-sample/${reference}/${d.kind}.pdf`,
        sha256: sha(reference, d.kind),
        source: d.kind === 'rate_confirmation' ? 'email_intake' : 'driver_app',
        filename: `${d.kind === 'rate_confirmation' ? 'RateCon' : d.kind.toUpperCase()}-${reference}.pdf`,
        contentType: 'application/pdf',
        byteSize: 180_000 + (reference % 7) * 13_000,
        pageCount: d.kind === 'rate_confirmation' ? 2 : 1,
        kind: d.kind,
        kindConfidence: 0.95,
        loadId,
        receivedFrom: d.kind === 'rate_confirmation' ? broker.email : 'driver app',
        receivedAt: new Date(d.at),
      });
      await recordValidation(s, document.id, []);
    }
  }

  async function newLoad(args: {
    broker: BrokerSpec;
    lane: LaneSpec;
    stops?: StopInput[];
    pickupAt: number;
    status: 'booked' | 'dispatched' | 'in_transit';
    truck: number;
    i: number;
    bookedAt: number;
  }) {
    const load = await createLoad(s, {
      source: 'manual',
      status: args.status,
      brokerName: args.broker.name,
      brokerLoadNumber: `${args.broker.key.slice(0, 3).toUpperCase()}-${48_100 + args.i * 17}`,
      equipment: 'DRY_VAN',
      commodity: COMMODITIES[args.i % COMMODITIES.length],
      weightLbs: 28_000 + ((args.i * 2_350) % 16_000),
      rate: { amount: rateCents(args.broker, args.lane), currency: 'USD' },
      rateIsLinehaul: false,
      expectedLoadedMiles: args.lane.miles,
      expectedDeadheadMiles: (args.i * 37) % 85,
      ...(args.status === 'booked' ? {} : { truckId: truckIds[args.truck], driverId: driverIds[args.truck] }),
      stops: args.stops ?? stopsFor(args.lane, args.pickupAt),
    });
    if (load.brokerId) brokerIds.set(args.broker.key, load.brokerId);
    backdate.push({
      loadId: load.id,
      bookedAt: new Date(args.bookedAt),
      dispatchedAt: args.status === 'booked' ? null : new Date(Math.min(args.pickupAt - 2 * HOUR, now)),
    });
    return load;
  }

  // A broker row appears when a load first names it (`createLoad` resolves
  // brokers by name). Contact details, terms, docket and a first FMCSA check
  // are written right after that first load, before it is invoiced.
  async function ensureBrokerDetails(spec: BrokerSpec) {
    const id = brokerIds.get(spec.key);
    if (!id) return;
    const [row] = await db.select({ email: brokers.email }).from(brokers).where(eq(brokers.id, id));
    if (row?.email) return;
    await db.update(brokers).set({ email: spec.email, paymentTermsDays: spec.termsDays }).where(eq(brokers.id, id));
    await updateBrokerDocket(s, id, { mcNumber: spec.mc, usdotNumber: spec.dot });
    await recordVerification(s, {
      brokerId: id,
      source: 'fmcsa',
      operatingStatus: 'Authorized',
      legalName: spec.name.toUpperCase(),
      raw: { seeded: true },
    });
  }

  // --- history: delivered, invoiced, mostly paid -----------------------------
  const paidAt: Array<{ invoiceId: string; sentAt: Date; paidAt: Date | null; createdAt: Date }> = [];
  let stuckDone = false;
  let shortDone = false;

  for (let h = 0; h < HISTORY_COUNT; h++) {
    const broker = SAMPLE_BROKERS[h % SAMPLE_BROKERS.length]!;
    const ln = LANES[(h + Math.floor(h / 6)) % LANES.length]!;
    const deliveredDaysAgo = 89 - Math.floor((h * 75) / (HISTORY_COUNT - 1));
    const deliveredAt = now - deliveredDaysAgo * DAY - 5 * HOUR;
    const pickupAt = deliveredAt - ln.transitHours * HOUR;
    const bookedAt = pickupAt - 2 * DAY;

    const load = await newLoad({ broker, lane: ln, pickupAt, status: 'in_transit', truck: h % 3, i: h, bookedAt });
    await ensureBrokerDetails(broker);
    await updateLoadStatus(s, load.id, { status: 'delivered', occurredAt: new Date(deliveredAt).toISOString() });
    await addDocs(load.id, load.reference, [
      { kind: 'rate_confirmation', at: bookedAt + HOUR },
      { kind: 'bol', at: pickupAt + HOUR },
      { kind: 'pod', at: deliveredAt + 2 * HOUR },
    ], broker);

    const linehaul = load.rateAmount ?? 0;
    const detention = h % 9 === 4 ? 15_000 : 0;
    const sentAt = deliveredAt + DAY;
    const invoice = await generateInvoice(s, {
      loadId: load.id,
      lineItems: [
        { code: 'LINEHAUL', description: `Linehaul ${ln.from.city}, ${ln.from.state} to ${ln.to.city}, ${ln.to.state}`, amountCents: linehaul },
        ...(detention ? [{ code: 'DETENTION', description: 'Detention, 2 hours at $75/hr', amountCents: detention }] : []),
      ],
      dueAt: new Date(sentAt + broker.termsDays * DAY).toISOString(),
    });
    await sendInvoice(s, invoice.id);

    const sentDaysAgo = (now - sentAt) / DAY;
    const payDays = broker.payDays + (((h * 13) % 7) - 3);
    let paid: Date | null = null;

    // One invoice Copper State never paid: 60+ days out, the ugly one.
    const stuck = !stuckDone && broker.key === 'copper' && sentDaysAgo > 55;
    // One Prairie invoice short-paid by $150 (lumper not reimbursed), so still open.
    const short = !shortDone && broker.key === 'prairie' && sentDaysAgo > 35 && sentDaysAgo < 60;

    if (stuck) {
      stuckDone = true;
    } else if (sentDaysAgo - payDays >= 1) {
      const receivedAt = new Date(sentAt + payDays * DAY);
      const amount = short ? invoice.totalAmount - 15_000 : invoice.totalAmount;
      await recordPayment(s, {
        invoiceId: invoice.id,
        amountCents: amount,
        source: 'broker_direct',
        receivedAt: receivedAt.toISOString(),
        reference: `ACH-${broker.key.toUpperCase()}-${load.reference}`,
        ...(short ? { notes: 'Short-paid $150: broker says lumper receipt was missing' } : {}),
      });
      if (short) shortDone = true;
      else paid = receivedAt;
    }
    paidAt.push({ invoiceId: invoice.id, sentAt: new Date(sentAt), paidAt: paid, createdAt: new Date(sentAt - 2 * HOUR) });
  }

  // --- hand-placed loads for the nudges ------------------------------------
  let special = 100;

  async function deliveredLoad(brokerKey: string, laneKey: string, daysAgo: number, withPod: boolean) {
    const broker = brokerSpec(brokerKey);
    const ln = lane(laneKey);
    const deliveredAt = now - daysAgo * DAY - 4 * HOUR;
    const pickupAt = deliveredAt - ln.transitHours * HOUR;
    const bookedAt = pickupAt - 2 * DAY;
    const load = await newLoad({ broker, lane: ln, pickupAt, status: 'in_transit', truck: special % 3, i: special++, bookedAt });
    await updateLoadStatus(s, load.id, { status: 'delivered', occurredAt: new Date(deliveredAt).toISOString() });
    await addDocs(load.id, load.reference, [
      { kind: 'rate_confirmation', at: bookedAt + HOUR },
      { kind: 'bol', at: pickupAt + HOUR },
      ...(withPod ? [{ kind: 'pod' as const, at: deliveredAt + 2 * HOUR }] : []),
    ], broker);
    return { load, deliveredAt };
  }

  // Delivered 8 days ago, no invoice, and no POD either — two nudges, one load.
  const noPod = await deliveredLoad('summit', 'ICT-DEN', 8, false);
  // Delivered 11 days ago, POD in hand, nobody invoiced it.
  const notInvoiced = await deliveredLoad('prairie', 'ICT-DFW', 11, true);
  // Delivered 2 days ago, not invoiced yet: normal, must NOT nudge.
  await deliveredLoad('heartland', 'ICT-MCI', 2, true);
  // Delivered 4 days ago with a draft invoice waiting to be sent.
  const drafted = await deliveredLoad('copper', 'OKC-ICT', 4, true);
  const draft = await generateInvoice(s, {
    loadId: drafted.load.id,
    lineItems: [{ code: 'LINEHAUL', description: 'Linehaul Oklahoma City, OK to Wichita, KS', amountCents: drafted.load.rateAmount ?? 0 }],
  });
  paidAt.push({ invoiceId: draft.id, sentAt: new Date(0), paidAt: null, createdAt: new Date(drafted.deliveredAt + 6 * HOUR) });

  // In transit, multi-stop, sitting at the second stop past free time.
  const heartland = brokerSpec('heartland');
  const detentionPickup = now - 7 * HOUR;
  const detentionLoad = await newLoad({
    broker: heartland,
    lane: lane('ICT-DFW'),
    pickupAt: detentionPickup,
    status: 'in_transit',
    truck: 0,
    i: special++,
    bookedAt: now - 3 * DAY,
    stops: [
      { type: 'pickup', city: 'Wichita', state: 'KS', facilityName: 'Air Capital Packaging', windowStart: new Date(detentionPickup).toISOString(), windowEnd: new Date(detentionPickup + 2 * HOUR).toISOString() },
      { type: 'delivery', city: 'Oklahoma City', state: 'OK', facilityName: 'Red Dirt Distribution', appointmentRequired: true, windowStart: new Date(now - 4 * HOUR).toISOString(), windowEnd: new Date(now - 3 * HOUR).toISOString() },
      { type: 'delivery', city: 'Dallas', state: 'TX', facilityName: 'Trinity Retail DC', windowStart: new Date(now + 5 * HOUR).toISOString(), windowEnd: new Date(now + 8 * HOUR).toISOString() },
    ],
  });
  const [pickupStop, secondStop] = detentionLoad.stops;
  await recordStopCheckinAsDriver(s, { loadId: detentionLoad.id, stopId: pickupStop!.id, milestone: 'arrived', occurredAt: new Date(detentionPickup + 15 * 60_000).toISOString() });
  await recordStopCheckinAsDriver(s, { loadId: detentionLoad.id, stopId: pickupStop!.id, milestone: 'departed', occurredAt: new Date(detentionPickup + 75 * 60_000).toISOString() });
  // Arrived 3h10m ago on a 2-hour-free broker: 70 minutes into detention.
  await recordStopCheckinAsDriver(s, { loadId: detentionLoad.id, stopId: secondStop!.id, milestone: 'arrived', occurredAt: new Date(now - 190 * 60_000).toISOString() });
  await addDocs(detentionLoad.id, detentionLoad.reference, [
    { kind: 'rate_confirmation', at: now - 3 * DAY + HOUR },
    { kind: 'bol', at: detentionPickup + 70 * 60_000 },
  ], heartland);

  // In transit, ordinary.
  const bluestem = brokerSpec('bluestem');
  const transit = await newLoad({ broker: bluestem, lane: lane('ICT-OMA'), pickupAt: now - 3 * HOUR, status: 'in_transit', truck: 1, i: special++, bookedAt: now - 2 * DAY });
  await addDocs(transit.id, transit.reference, [
    { kind: 'rate_confirmation', at: now - 2 * DAY + HOUR },
    { kind: 'bol', at: now - 2 * HOUR },
  ], bluestem);

  // Redline's open loads: one dispatched for tomorrow, one booked for later.
  const redline = brokerSpec('redline');
  const redDispatched = await newLoad({ broker: redline, lane: lane('ICT-MCI'), pickupAt: now + 20 * HOUR, status: 'dispatched', truck: 2, i: special++, bookedAt: now - DAY });
  const redBooked = await newLoad({ broker: redline, lane: lane('TUL-ICT'), pickupAt: now + 3 * DAY, status: 'booked', truck: 0, i: special++, bookedAt: now - 6 * HOUR });
  for (const l of [redDispatched, redBooked]) {
    await addDocs(l.id, l.reference, [{ kind: 'rate_confirmation', at: now - 5 * HOUR }], redline);
  }

  // Booked, Summit, pickup in two days.
  const summit = brokerSpec('summit');
  const booked = await newLoad({ broker: summit, lane: lane('ICT-DEN'), pickupAt: now + 2 * DAY, status: 'booked', truck: 1, i: special++, bookedAt: now - 4 * HOUR });
  await addDocs(booked.id, booked.reference, [{ kind: 'rate_confirmation', at: now - 3 * HOUR }], summit);

  // Cancelled by the broker.
  const prairie = brokerSpec('prairie');
  const cancelled = await newLoad({ broker: prairie, lane: lane('OKC-ICT'), pickupAt: now - 5 * DAY, status: 'booked', truck: 2, i: special++, bookedAt: now - 8 * DAY });
  await updateLoadStatus(s, cancelled.id, { status: 'cancelled', reason: 'Broker cancelled: shipper pushed the order a week' });

  // --- authority change on Redline -------------------------------------------
  const redlineId = brokerIds.get('redline')!;
  await recordScheduledVerification(db, {
    orgId: org.id,
    brokerId: redlineId,
    brokerName: redline.name,
    source: 'fmcsa',
    operatingStatus: 'Not authorized',
    legalName: redline.name.toUpperCase(),
    raw: { seeded: true, note: 'Authority revoked: insurance lapsed' },
    previousOperatingStatus: 'Authorized',
  });

  // --- backdating --------------------------------------------------------------
  for (const b of backdate) {
    await db
      .update(loads)
      .set({ createdAt: b.bookedAt, bookedAt: b.bookedAt, ...(b.dispatchedAt ? { dispatchedAt: b.dispatchedAt } : {}) })
      .where(eq(loads.id, b.loadId));
  }
  for (const p of paidAt) {
    await db
      .update(invoices)
      .set({
        createdAt: p.createdAt,
        ...(p.sentAt.getTime() > 0 ? { sentAt: p.sentAt } : {}),
        ...(p.paidAt ? { paidAt: p.paidAt } : {}),
      })
      .where(eq(invoices.id, p.invoiceId));
  }
  // The first checks happened when each broker was first used, ~90 days ago;
  // Redline's lapse was caught by last night's re-check.
  await db
    .update(brokerVerifications)
    .set({ checkedAt: new Date(now - 90 * DAY) })
    .where(and(eq(brokerVerifications.orgId, org.id), sql`${brokerVerifications.operatingStatus} = 'Authorized'`));
  await db
    .update(brokerVerifications)
    .set({ checkedAt: new Date(now - 10 * HOUR) })
    .where(and(eq(brokerVerifications.orgId, org.id), sql`${brokerVerifications.operatingStatus} = 'Not authorized'`));
  // Stops: pickups and deliveries of delivered loads happened on schedule.
  await db.execute(sql`
    update load_stops st
       set arrived_at = st.window_start + interval '20 minutes',
           departed_at = st.window_start + interval '95 minutes'
      from loads l
     where l.id = st.load_id and l.org_id = ${org.id}
       and l.status in ('delivered','invoiced','paid')
       and st.arrived_at is null`);

  const [count] = await db.select({ n: sql<number>`count(*)::int` }).from(loads).where(eq(loads.orgId, org.id));

  // Handled, not delivered: see the note above.
  await db.execute(
    sql`update event_outbox set processed_at = now(), last_error = 'demo fill: not sent'
         where org_id = ${org.id} and seq > ${outboxBefore}::bigint and processed_at is null`,
  );

  return {
    orgId: org.id,
    loadCount: Number(count?.n ?? 0),
    refs: {
      deliveredNotInvoiced: [notInvoiced.load.reference, noPod.load.reference].sort((a, b) => a - b),
      missingPod: noPod.load.reference,
      detention: detentionLoad.reference,
      authorityChangeOpenLoads: [redDispatched.reference, redBooked.reference],
    },
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main() {
  const url = process.env['DATABASE_URL'];
  if (!url) {
    console.error('Set DATABASE_URL to the local test database first:\n  export DATABASE_URL=postgres://haulq:haulq@localhost:5434/haulq');
    process.exit(1);
  }
  // Imported here, not at the top: the guard module exits the process on a
  // remote URL as a side effect, and importing this file must not do that.
  const { testDatabaseProblem } = await import('../test-database-guard.ts');
  const problem = testDatabaseProblem(process.env);
  if (problem) {
    console.error(problem);
    process.exit(1);
  }

  const db = createDatabase({ url, max: 2 });
  const started = Date.now();
  try {
    const result = await seedQuinnSample(db);
    console.log(`Seeded ${QUINN_SAMPLE_NAME} (${QUINN_SAMPLE_SLUG}) in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await closeDatabase(db);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
