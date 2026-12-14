/**
 * The Quinn sample seed (QUINN_BUILD_PLAN.md Phase 0): it runs twice cleanly,
 * the second run lands in the same state as the first, and the data trips
 * every nudge rule in the plan's 1.6 table.
 *
 * Removes the sample org afterwards: it is an `active` carrier with a stop in
 * detention, and other suites sweep across every org.
 *
 * Skips without DATABASE_URL, same as the rest of the package.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import { closeDatabase, createDatabase, type Database } from '../client.ts';
import { scope, type Scope } from '../context.ts';
import { eventLog } from '../schema/events.ts';
import { invoices } from '../schema/pay.ts';
import { loads } from '../schema/loads.ts';
import { orgs } from '../schema/tenancy.ts';
import { actionQueue } from '../repositories/insights.ts';
import { listDocuments } from '../repositories/documents.ts';
import { findDetentionCandidates } from '../repositories/track.ts';
import {
  AUTHORITY_CHANGE_BROKER,
  QUINN_SAMPLE_SLUG,
  removeQuinnSample,
  seedQuinnSample,
  type QuinnSampleResult,
} from './seed-quinn-sample.ts';

const url = process.env['DATABASE_URL'];
const suite = url ? describe : describe.skip;

async function snapshot(db: Database, orgId: string) {
  const [l] = await db.select({ n: sql<number>`count(*)::int` }).from(loads).where(eq(loads.orgId, orgId));
  const byStatus = await db
    .select({ status: invoices.status, n: sql<number>`count(*)::int`, total: sql<number>`sum(${invoices.totalAmount})::bigint` })
    .from(invoices)
    .where(eq(invoices.orgId, orgId))
    .groupBy(invoices.status)
    .orderBy(invoices.status);
  return { loads: l!.n, invoices: byStatus.map((r) => ({ status: r.status, n: r.n, total: Number(r.total) })) };
}

suite('seedQuinnSample', () => {
  let db: Database;
  let first: QuinnSampleResult;
  let second: QuinnSampleResult;
  let s: Scope;
  let firstSnapshot: Awaited<ReturnType<typeof snapshot>>;

  before(async () => {
    db = createDatabase({ url: url!, max: 2 });
    first = await seedQuinnSample(db);
    firstSnapshot = await snapshot(db, first.orgId);
    second = await seedQuinnSample(db);
    s = scope(db, { orgId: second.orgId, actor: { type: 'system', name: 'seed-test' }, correlationId: 'seed-test' });
  });

  after(async () => {
    await removeQuinnSample(db);
    await closeDatabase(db);
  });

  it('sends nothing: every alert the fill queued is already marked handled', async () => {
    const rows = await db.execute<{ topic: string; pending: number; handled: number }>(sql`
      select topic,
             count(*) filter (where processed_at is null)::int as pending,
             count(*) filter (where last_error = 'demo fill: not sent')::int as handled
        from event_outbox where org_id = ${second.orgId} group by topic`);
    const pending = rows.filter((r) => r.pending > 0 && r.topic !== 'org.created');
    assert.deepEqual(pending, [], 'nothing from the fill is left for the outbox runner');
    assert.ok(rows.some((r) => r.topic === 'invoice.paid' && r.handled > 0), 'the paid invoices did queue alerts, now handled');
  });

  it('runs twice and leaves exactly one sample org, in the same state', async () => {
    const rows = await db.select({ id: orgs.id }).from(orgs).where(eq(orgs.slug, QUINN_SAMPLE_SLUG));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.id, second.orgId);
    assert.notEqual(first.orgId, second.orgId, 'the reset recreates the org');

    // Nothing of the first run survives.
    const [leftover] = await db.select({ n: sql<number>`count(*)::int` }).from(loads).where(eq(loads.orgId, first.orgId));
    assert.equal(leftover!.n, 0);

    assert.deepEqual(await snapshot(db, second.orgId), firstSnapshot);
    assert.deepEqual(second.refs, first.refs, 'load references are the same on every run');
    assert.ok(second.loadCount >= 55 && second.loadCount <= 65, `about 60 loads, got ${second.loadCount}`);
  });

  it('actionQueue returns non-empty lists for both nudges', async () => {
    const q = await actionQueue(s);
    assert.ok(q.deliveredNotInvoiced.length > 0, 'delivered but not invoiced');
    assert.ok(q.overdueInvoices.length > 0, 'overdue invoices');
    // Invoice 26 is short-paid: $375 billed, $225 in, $150 still owed.
    const shortPaid = q.overdueInvoices.find((i) => i.reference === 26)!;
    assert.deepEqual([shortPaid.totalCents, shortPaid.owedCents], [37_500, 15_000]);
    assert.ok(q.overdueInvoices.filter((i) => i.reference !== 26).every((i) => i.owedCents === i.totalCents));
    assert.ok(q.deliveredNotInvoiced.every((d) => d.daysSinceDelivered >= 7));
    assert.deepEqual(
      q.deliveredNotInvoiced.map((d) => d.reference).sort((a, b) => a - b),
      second.refs.deliveredNotInvoiced,
    );
  });

  it('has a delivered load with no POD', async () => {
    const [missing] = await db.select({ id: loads.id }).from(loads).where(and(eq(loads.orgId, second.orgId), eq(loads.reference, second.refs.missingPod)));
    const docs = await listDocuments(s, { loadId: missing!.id });
    assert.ok(docs.items.length > 0, 'it has other paperwork');
    assert.ok(!docs.items.some((d) => d.kind === 'pod'));
  });

  it('has a broker with open loads whose authority changed', async () => {
    const events = await db
      .select({ data: eventLog.data })
      .from(eventLog)
      .where(and(eq(eventLog.orgId, second.orgId), eq(eventLog.verb, 'broker.verification_changed')));
    assert.equal(events.length, 1);
    assert.match(JSON.stringify(events[0]!.data), new RegExp(AUTHORITY_CHANGE_BROKER));
    assert.equal(second.refs.authorityChangeOpenLoads.length, 2);
  });

  it('has a stop running into detention now', async () => {
    const candidates = (await findDetentionCandidates(db)).filter((c) => c.orgId === second.orgId);
    assert.deepEqual(candidates.map((c) => [c.reference, c.stopSeq]), [[second.refs.detention, 2]]);
  });

  it('has one broker who pays much slower than the rest', async () => {
    const rows = await db.execute<{ broker: string; days: string }>(sql`
      select b.name as broker, avg(extract(epoch from (i.paid_at - i.sent_at)) / 86400) as days
        from invoices i join loads l on l.id = i.load_id join brokers b on b.id = l.broker_id
       where i.org_id = ${second.orgId} and i.status = 'paid'
       group by b.name order by days desc`);
    const days = [...rows].map((r) => Number(r.days));
    assert.ok(days[0]! - days[1]! >= 10, `slowest broker stands out: ${JSON.stringify([...rows])}`);
  });
});
