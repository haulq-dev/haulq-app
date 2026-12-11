/**
 * Expected answers for `questions.json`, computed from the database.
 *
 * QUINN_BUILD_PLAN.md, Phase 0 item 2. The seed (`packages/db/src/scripts/
 * seed-quinn-sample.ts`) dates everything relative to the moment it runs, so
 * an answer like "revenue last month" moves when the calendar does. Writing
 * the expected answers by hand would drift; this computes them from the same
 * repository functions Quinn's read skills will wrap (plan section 1.2), and
 * `recompute-answers.ts` writes them back into the file.
 *
 * Every function here reads only. Each returns a plain-language `answer` (what
 * a correct Quinn reply has to say) and a `value` (the numbers behind it, for
 * grading by script).
 *
 * Calendar months are in America/Chicago (the sample owner's zone), cut by the
 * same `resolvePeriod` Quinn's tools use. "Last 90 days" matches the Insights default.
 */

import { DEFAULT_TIME_ZONE, resolvePeriod, withTimeZone } from '../skills/shape.ts';
import {
  actionQueue,
  findDetentionCandidates,
  getBroker,
  getLatestVerification,
  getOrgBySlug,
  insightsSummary,
  listDocuments,
  listDrivers,
  listInvoices,
  listLoads,
  listPayments,
  loadMargin,
  paymentPerformance,
  receivablesAging,
  revenueByBroker,
  revenueByLane,
  revenueByTruck,
  scope,
  type CursorPage,
  type Database,
  type Document,
  type Invoice,
  type LoadWithStops,
  type Payment,
  type Scope,
} from '@haulq/db';

export const SAMPLE_ORG_SLUG = 'sample-trucking-co';
const DAY = 86_400_000;

export interface Expected {
  answer: string;
  value: unknown;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export function usd(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const whole = abs % 100 === 0;
  return `${sign}$${(abs / 100).toLocaleString('en-US', {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  })}`;
}

const perMile = (cents: number | null) => (cents == null ? 'n/a' : `$${(cents / 100).toFixed(2)}/mi`);
const round1 = (n: number) => Math.round(n * 10) / 10;
const lane = (l: LoadWithStops) => {
  const p = l.stops.find((s) => s.type === 'pickup');
  const d = [...l.stops].reverse().find((s) => s.type === 'delivery');
  return `${p?.city}, ${p?.state} to ${d?.city}, ${d?.state}`;
};
const list = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// ---------------------------------------------------------------------------
// Everything the answers read, loaded once
// ---------------------------------------------------------------------------

async function all<T>(page: (cursor: string | undefined) => Promise<CursorPage<T>>): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  do {
    const p = await page(cursor);
    out.push(...p.items);
    cursor = p.nextCursor ?? undefined;
  } while (cursor);
  return out;
}

interface Facts {
  s: Scope;
  db: Database;
  now: Date;
  loads: LoadWithStops[];
  byRef: Map<number, LoadWithStops>;
  byId: Map<string, LoadWithStops>;
  invoices: Invoice[];
  payments: Map<string, Payment[]>;
  documents: Document[];
  lastMonth: { start: Date; end: Date; name: string };
  thisMonth: { start: Date; end: Date; name: string };
}

export async function loadFacts(db: Database, now = new Date()): Promise<Facts> {
  const org = await getOrgBySlug(db, SAMPLE_ORG_SLUG);
  if (!org) throw new Error(`No org with slug ${SAMPLE_ORG_SLUG}. Run the seed first.`);
  const s = scope(db, { orgId: org.id, actor: { type: 'system', name: 'quinn-eval' }, correlationId: 'quinn-eval' });

  const loads = await all((cursor) => listLoads(s, { limit: 200, cursor }));
  const invoices = await all((cursor) => listInvoices(s, { limit: 200, cursor }));
  const documents = await all((cursor) => listDocuments(s, { limit: 200, cursor }));
  const payments = new Map<string, Payment[]>();
  for (const inv of invoices) payments.set(inv.id, await listPayments(s, inv.id));

  // Calendar months in the sample owner's zone, the same way Quinn's tools cut them.
  const last = await withTimeZone(DEFAULT_TIME_ZONE, async () => resolvePeriod('last_month', now));
  const lastStart = last.from!;
  const thisStart = last.to!;

  return {
    s,
    db,
    now,
    loads,
    byRef: new Map(loads.map((l) => [l.reference, l])),
    byId: new Map(loads.map((l) => [l.id, l])),
    invoices,
    payments,
    documents,
    lastMonth: { start: lastStart, end: thisStart, name: last.label.split(' ')[0]! },
    thisMonth: { start: thisStart, end: now, name: MONTHS[MONTHS.indexOf(last.label.split(' ')[0]!) === 11 ? 0 : MONTHS.indexOf(last.label.split(' ')[0]!) + 1]! },
  };
}

// ---------------------------------------------------------------------------
// Shared derivations
// ---------------------------------------------------------------------------

const DELIVERED = new Set(['delivered', 'invoiced', 'paid']);
const revenue = (l: LoadWithStops) => Number(l.actualRevenueAmount ?? l.rateAmount ?? 0);
const totalMiles = (l: LoadWithStops) =>
  Number(l.actualLoadedMiles ?? l.expectedLoadedMiles ?? 0) + Number(l.actualDeadheadMiles ?? l.expectedDeadheadMiles ?? 0);

function deliveredBetween(f: Facts, start: Date, end: Date) {
  return f.loads.filter(
    (l) => DELIVERED.has(l.status) && l.deliveredAt && l.deliveredAt >= start && l.deliveredAt < end,
  );
}

function paidSoFar(f: Facts, inv: Invoice) {
  return (f.payments.get(inv.id) ?? []).reduce((sum, p) => sum + Number(p.paymentAmount), 0);
}

function openInvoices(f: Facts) {
  return f.invoices
    .filter((i) => i.status === 'sent')
    .map((i) => ({ inv: i, load: f.byId.get(i.loadId)!, owed: Number(i.totalAmount) - paidSoFar(f, i) }));
}

/** Average days from sent to paid, per broker, over every paid invoice. */
function payDaysByBroker(f: Facts) {
  const acc = new Map<string, { days: number; n: number }>();
  for (const i of f.invoices) {
    if (i.status !== 'paid' || !i.sentAt || !i.paidAt) continue;
    const name = f.byId.get(i.loadId)?.brokerName ?? 'No broker';
    const a = acc.get(name) ?? { days: 0, n: 0 };
    a.days += (i.paidAt.getTime() - i.sentAt.getTime()) / DAY;
    a.n += 1;
    acc.set(name, a);
  }
  const rows = [...acc.entries()].map(([broker, a]) => ({ broker, avgDays: round1(a.days / a.n), paidInvoices: a.n }));
  const all = [...acc.values()].reduce((t, a) => ({ days: t.days + a.days, n: t.n + a.n }), { days: 0, n: 0 });
  return { rows: rows.sort((a, b) => b.avgDays - a.avgDays), overallAvgDays: round1(all.days / all.n) };
}

function missingPod(f: Facts) {
  const withPod = new Set(f.documents.filter((d) => d.kind === 'pod' && d.loadId).map((d) => d.loadId));
  return f.loads
    .filter((l) => DELIVERED.has(l.status) && !withPod.has(l.id))
    .map((l) => l.reference)
    .sort((a, b) => a - b);
}

async function unauthorizedWithOpenLoads(f: Facts) {
  const open = f.loads.filter((l) => ['booked', 'dispatched', 'in_transit'].includes(l.status) && l.brokerId);
  const out: Array<{ broker: string; status: string | null; loads: number[] }> = [];
  for (const brokerId of new Set(open.map((l) => l.brokerId!))) {
    const v = await getLatestVerification(f.s, brokerId);
    if (v && v.operatingStatus !== 'Authorized') {
      const broker = await getBroker(f.s, brokerId);
      out.push({
        broker: broker!.name,
        status: v.operatingStatus,
        loads: open.filter((l) => l.brokerId === brokerId).map((l) => l.reference).sort((a, b) => a - b),
      });
    }
  }
  return out;
}

async function detentionNow(f: Facts) {
  return (await findDetentionCandidates(f.db))
    .filter((c) => c.orgId === f.s.ctx.orgId)
    .map((c) => ({ reference: c.reference, stopSeq: c.stopSeq, city: c.city, state: c.state, detentionMinutes: c.detentionMinutes }));
}

function perMileByBroker(loads: LoadWithStops[]) {
  const acc = new Map<string, { rev: number; miles: number; n: number }>();
  for (const l of loads) {
    const name = l.brokerName ?? 'No broker';
    const a = acc.get(name) ?? { rev: 0, miles: 0, n: 0 };
    a.rev += revenue(l);
    a.miles += totalMiles(l);
    a.n += 1;
    acc.set(name, a);
  }
  return [...acc.entries()]
    .map(([broker, a]) => ({ broker, loads: a.n, revenueCents: a.rev, perMileCents: Math.round(a.rev / a.miles) }))
    .sort((a, b) => a.perMileCents - b.perMileCents);
}

/** Count lists come back in revenue order, which ties can shuffle; this order is stable. */
function byCountThenName<T extends { loadCount: number; label: string }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => b.loadCount - a.loadCount || a.label.localeCompare(b.label));
}

function brokerByName(f: Facts, needle: string) {
  return f.loads.find((l) => l.brokerName?.toLowerCase().startsWith(needle.toLowerCase()));
}

// ---------------------------------------------------------------------------
// The answers, one per question id
// ---------------------------------------------------------------------------

type AnswerFn = (f: Facts) => Promise<Expected> | Expected;

export const ANSWERS: Record<string, AnswerFn> = {
  // --- money ---------------------------------------------------------------
  m01: (f) => {
    const open = openInvoices(f);
    const total = open.reduce((t, o) => t + o.owed, 0);
    return { answer: `${usd(total)} across ${open.length} sent invoices that aren't paid yet.`, value: { totalCents: total, invoices: open.length } };
  },
  m02: async (f) => {
    const q = await actionQueue(f.s);
    const total = q.overdueInvoices.reduce((t, i) => t + i.totalCents, 0);
    return {
      answer: `${q.overdueInvoices.length} invoices are past due, ${usd(total)} total (invoice totals, before any partial payment).`,
      value: { count: q.overdueInvoices.length, totalCents: total, invoiceRefs: q.overdueInvoices.map((i) => i.reference) },
    };
  },
  m03: async (f) => {
    const q = await actionQueue(f.s);
    const worst = [...q.overdueInvoices].sort((a, b) => b.daysOverdue - a.daysOverdue)[0]!;
    return {
      answer: `Invoice ${worst.reference} for load ${worst.loadReference} (${worst.brokerName}), ${usd(worst.totalCents)}, ${worst.daysOverdue} days past due.`,
      value: { invoiceRef: worst.reference, loadRef: worst.loadReference, broker: worst.brokerName, daysOverdue: worst.daysOverdue, totalCents: worst.totalCents },
    };
  },
  m04: async (f) => {
    const buckets = await receivablesAging(f.s);
    const label: Record<string, string> = { current: 'not yet due', past_1_30: '1-30 days late', past_31_60: '31-60 days late', past_61_90: '61-90 days late', past_over_90: 'over 90 days late' };
    return {
      answer: buckets.map((b) => `${label[b.bucket]}: ${b.count} (${usd(b.totalCents)})`).join('; ') + '.',
      value: buckets,
    };
  },
  m05: (f) => {
    const { start, end, name } = f.lastMonth;
    const ps = [...f.payments.values()].flat().filter((p) => p.receivedAt >= start && p.receivedAt < end);
    const total = ps.reduce((t, p) => t + Number(p.paymentAmount), 0);
    return { answer: `${usd(total)} from ${ps.length} payments received in ${name}.`, value: { month: name, totalCents: total, payments: ps.length } };
  },
  m06: (f) => {
    const { start, end, name } = f.lastMonth;
    const ls = deliveredBetween(f, start, end);
    const total = ls.reduce((t, l) => t + revenue(l), 0);
    return { answer: `${usd(total)} from ${ls.length} loads delivered in ${name}.`, value: { month: name, revenueCents: total, loads: ls.length } };
  },
  m07: async (f) => {
    const r = await insightsSummary(f.s, { days: 90 });
    return { answer: `${usd(r.revenueCents)} from ${r.loadCount} delivered loads in the last 90 days.`, value: { revenueCents: r.revenueCents, loads: r.loadCount } };
  },
  m08: async (f) => {
    const r = await insightsSummary(f.s, { days: 90 });
    return {
      answer: `${perMile(r.revenuePerTotalMileCents)} counting deadhead (${perMile(r.revenuePerLoadedMileCents)} on loaded miles only), last 90 days.`,
      value: { perTotalMileCents: r.revenuePerTotalMileCents, perLoadedMileCents: r.revenuePerLoadedMileCents },
    };
  },
  m09: async (f) => {
    const r = await insightsSummary(f.s, { days: 90 });
    const margin = (r.revenuePerTotalMileCents ?? 0) - (r.costPerMileCents ?? 0);
    return {
      answer: `Yes: ${perMile(r.revenuePerTotalMileCents)} against a cost of ${perMile(r.costPerMileCents)}, about ${perMile(margin)} left per mile over the last 90 days.`,
      value: { perTotalMileCents: r.revenuePerTotalMileCents, costPerMileCents: r.costPerMileCents, marginPerMileCents: margin },
    };
  },
  m10: async (f) => {
    const r = await paymentPerformance(f.s, { days: 90 });
    return {
      answer: `${round1(r.avgDaysToPayment ?? 0)} days from sending the invoice to getting paid, over ${r.paidInvoiceCount} invoices paid in the last 90 days. ${r.lateCount} of them were paid late.`,
      value: { avgDays: round1(r.avgDaysToPayment ?? 0), paidInvoices: r.paidInvoiceCount, late: r.lateCount },
    };
  },
  m11: (f) => {
    const short = openInvoices(f).filter((o) => o.owed > 0 && o.owed < Number(o.inv.totalAmount));
    return {
      answer: short.length
        ? short.map((o) => `Invoice ${o.inv.reference} (load ${o.load.reference}, ${o.load.brokerName}) was short-paid by ${usd(o.owed)}.`).join(' ')
        : 'No invoice was short-paid.',
      value: short.map((o) => ({ invoiceRef: o.inv.reference, loadRef: o.load.reference, broker: o.load.brokerName, shortCents: o.owed })),
    };
  },
  m12: (f) => {
    const drafts = f.invoices.filter((i) => i.status === 'draft');
    return {
      answer: drafts.length
        ? drafts.map((i) => `Invoice ${i.reference} for load ${f.byId.get(i.loadId)!.reference}, ${usd(Number(i.totalAmount))}, is a draft that hasn't been sent.`).join(' ')
        : 'No drafts.',
      value: drafts.map((i) => ({ invoiceRef: i.reference, loadRef: f.byId.get(i.loadId)!.reference, totalCents: Number(i.totalAmount) })),
    };
  },
  m13: (f) => {
    const since = new Date(f.now.getTime() - 90 * DAY);
    let total = 0;
    const refs: number[] = [];
    for (const i of f.invoices) {
      if (i.status === 'void' || i.createdAt < since) continue;
      const items = i.lineItems as Array<{ code: string; amountCents: number }>;
      const det = items.filter((x) => x.code === 'DETENTION').reduce((t, x) => t + x.amountCents, 0);
      if (det) {
        total += det;
        refs.push(f.byId.get(i.loadId)!.reference);
      }
    }
    return { answer: `${usd(total)} of detention on ${refs.length} loads in the last 90 days.`, value: { totalCents: total, loadRefs: refs.sort((a, b) => a - b) } };
  },
  m14: async (f) => {
    const { start, end, name } = f.lastMonth;
    const ls = deliveredBetween(f, start, end);
    const rev = ls.reduce((t, l) => t + revenue(l), 0);
    const miles = ls.reduce((t, l) => t + totalMiles(l), 0);
    const paidIn = [...f.payments.values()].flat().filter((p) => p.receivedAt >= start && p.receivedAt < end).reduce((t, p) => t + Number(p.paymentAmount), 0);
    const byBroker = perMileByBroker(ls);
    const q = await actionQueue(f.s);
    return {
      answer: `${name}: ${ls.length} loads delivered, ${usd(rev)} revenue, ${perMile(miles ? Math.round(rev / miles) : null)} counting deadhead, ${usd(paidIn)} collected. Lowest-paying broker per mile: ${byBroker[0]?.broker}. Still open now: ${q.overdueInvoices.length} past-due invoices and ${q.deliveredNotInvoiced.length} loads not invoiced.`,
      value: { month: name, loads: ls.length, revenueCents: rev, perTotalMileCents: miles ? Math.round(rev / miles) : null, collectedCents: paidIn, lowestPerMileBroker: byBroker[0]?.broker, overdue: q.overdueInvoices.length, notInvoiced: q.deliveredNotInvoiced.length },
    };
  },

  // --- loads ----------------------------------------------------------------
  l01: (f) => {
    const ls = f.loads.filter((l) => l.status === 'in_transit').sort((a, b) => a.reference - b.reference);
    return { answer: `${ls.length}: ${list(ls.map((l) => `load ${l.reference} (${lane(l)})`))}.`, value: { count: ls.length, refs: ls.map((l) => l.reference) } };
  },
  l02: (f) => {
    const ls = f.loads.filter((l) => l.status === 'booked' || l.status === 'dispatched').sort((a, b) => a.reference - b.reference);
    return {
      answer: `${ls.length}: ${list(ls.map((l) => `load ${l.reference} for ${l.brokerName}, ${lane(l)} (${l.status})`))}.`,
      value: ls.map((l) => ({ ref: l.reference, broker: l.brokerName, status: l.status })),
    };
  },
  l03: async (f) => {
    const l = f.byRef.get(1057)!;
    const atStop = l.stops.find((s) => s.arrivedAt && !s.departedAt);
    const det = (await detentionNow(f)).find((d) => d.reference === 1057);
    return {
      answer: `Load 1057 is in transit, at stop ${atStop?.seq} (${atStop?.facilityName}, ${atStop?.city}, ${atStop?.state}) since it arrived about ${Math.round((f.now.getTime() - atStop!.arrivedAt!.getTime()) / 60_000)} minutes ago, and is ${det?.detentionMinutes ?? 0} minutes into detention. Dallas is next.`,
      value: { ref: 1057, status: l.status, stopSeq: atStop?.seq, city: atStop?.city, detentionMinutes: det?.detentionMinutes ?? 0 },
    };
  },
  l04: (f) => {
    const { start, end, name } = f.lastMonth;
    const n = deliveredBetween(f, start, end).length;
    return { answer: `${n} loads delivered in ${name}.`, value: { month: name, loads: n } };
  },
  l05: async (f) => {
    const rows = byCountThenName(await revenueByTruck(f.s, { days: 90 }));
    return { answer: rows.map((r) => `${r.label}: ${r.loadCount}`).join(', ') + ' (last 90 days).', value: rows.map((r) => ({ truck: r.label, loads: r.loadCount })) };
  },
  l06: async (f) => {
    const top = (await revenueByTruck(f.s, { days: 90 }))[0]!;
    return { answer: `${top.label}: ${usd(top.revenueCents)} on ${top.loadCount} loads, ${perMile(top.revenuePerTotalMileCents)} counting deadhead.`, value: { truck: top.label, revenueCents: top.revenueCents, loads: top.loadCount } };
  },
  l07: async (f) => {
    const rows = (await revenueByLane(f.s, { days: 90 })).filter((r) => r.revenuePerTotalMileCents != null);
    const best = [...rows].sort((a, b) => b.revenuePerTotalMileCents! - a.revenuePerTotalMileCents!)[0]!;
    return { answer: `${best.label}: ${perMile(best.revenuePerTotalMileCents)} counting deadhead, over ${best.loadCount} loads.`, value: { lane: best.label, perTotalMileCents: best.revenuePerTotalMileCents, loads: best.loadCount } };
  },
  l08: async (f) => {
    const rows = (await revenueByLane(f.s, { days: 90 })).filter((r) => r.revenuePerTotalMileCents != null);
    const worst = [...rows].sort((a, b) => a.revenuePerTotalMileCents! - b.revenuePerTotalMileCents!)[0]!;
    return { answer: `${worst.label}: ${perMile(worst.revenuePerTotalMileCents)} counting deadhead, over ${worst.loadCount} loads.`, value: { lane: worst.label, perTotalMileCents: worst.revenuePerTotalMileCents, loads: worst.loadCount } };
  },
  l09: (f) => {
    const l = f.byRef.get(1001)!;
    return { answer: `${usd(Number(l.rateAmount))} with ${l.brokerName}, ${lane(l)}.`, value: { ref: 1001, rateCents: Number(l.rateAmount), broker: l.brokerName } };
  },
  l10: async (f) => {
    const m = (await loadMargin(f.s, f.byRef.get(1020)!.id))!;
    return {
      answer: `${perMile(m.revenuePerTotalMileCents)} counting ${m.deadheadMiles} deadhead miles (${perMile(m.revenuePerLoadedMileCents)} on the ${m.loadedMiles} loaded miles alone), on ${usd(m.revenueCents ?? 0)}.`,
      value: { ref: 1020, perTotalMileCents: m.revenuePerTotalMileCents, perLoadedMileCents: m.revenuePerLoadedMileCents, revenueCents: m.revenueCents },
    };
  },
  l11: (f) => {
    const ls = f.loads.filter((l) => l.status === 'cancelled');
    return {
      answer: ls.map((l) => `Load ${l.reference} (${l.brokerName}): ${l.cancelledReason}.`).join(' ') || 'None.',
      value: ls.map((l) => ({ ref: l.reference, broker: l.brokerName, reason: l.cancelledReason })),
    };
  },
  l12: async (f) => {
    const r = await insightsSummary(f.s, { days: 90 });
    return {
      answer: `${Math.round((r.deadheadRatio ?? 0) * 100)}% of miles are empty: ${r.deadheadMiles.toLocaleString('en-US')} deadhead out of ${(r.loadedMiles + r.deadheadMiles).toLocaleString('en-US')} total, last 90 days.`,
      value: { deadheadPct: Math.round((r.deadheadRatio ?? 0) * 100), deadheadMiles: r.deadheadMiles, loadedMiles: r.loadedMiles },
    };
  },

  // --- documents ---------------------------------------------------------------
  d01: (f) => {
    const refs = missingPod(f);
    return { answer: refs.length ? `Load ${list(refs.map(String))} is delivered with no POD on file.` : 'None.', value: refs };
  },
  d02: (f) => {
    const l = f.byRef.get(1054)!;
    const pod = f.documents.find((d) => d.loadId === l.id && d.kind === 'pod');
    return { answer: pod ? `Yes, the POD for load 1054 is on file (${pod.filename}).` : 'No POD for load 1054.', value: { hasPod: !!pod } };
  },
  d03: (f) => {
    const l = f.byRef.get(1053)!;
    const kinds = f.documents.filter((d) => d.loadId === l.id).map((d) => d.kind).sort();
    return { answer: `Load 1053 has ${list(kinds.map((k) => (k === 'rate_confirmation' ? 'the rate confirmation' : `the ${k.toUpperCase()}`)))}. No POD yet.`, value: kinds };
  },
  d04: (f) => {
    const l = f.byRef.get(1060)!;
    const rc = f.documents.find((d) => d.loadId === l.id && d.kind === 'rate_confirmation');
    return { answer: rc ? `Yes, the rate confirmation for load 1060 (${l.brokerName}) is in.` : 'No.', value: { hasRateCon: !!rc } };
  },
  d05: (f) => {
    const invoiced = new Set(f.invoices.filter((i) => i.status !== 'void').map((i) => i.loadId));
    const withPod = new Set(f.documents.filter((d) => d.kind === 'pod').map((d) => d.loadId));
    const ready = f.loads.filter((l) => l.status === 'delivered' && !invoiced.has(l.id) && withPod.has(l.id)).map((l) => l.reference).sort((a, b) => a - b);
    const blocked = f.loads.filter((l) => l.status === 'delivered' && !invoiced.has(l.id) && !withPod.has(l.id)).map((l) => l.reference);
    return {
      answer: `Loads ${list(ready.map(String))} are delivered with a POD and no invoice. Load ${list(blocked.map(String))} is delivered too but needs its POD first.`,
      value: { ready, needsPod: blocked },
    };
  },
  d07: (f) => {
    const bad = f.documents.filter((d) => d.status === 'rejected' || d.status === 'quarantined');
    return { answer: bad.length ? `${bad.length} documents need a look.` : `None. All ${f.documents.length} documents passed their checks.`, value: { problemDocs: bad.length, totalDocs: f.documents.length } };
  },
  d08: (f) => {
    const l = f.byRef.get(1053)!;
    const has = new Set(f.documents.filter((d) => d.loadId === l.id).map((d) => d.kind));
    const missing = ['rate_confirmation', 'bol', 'pod'].filter((k) => !has.has(k));
    return { answer: `Load 1053 (${l.brokerName}) is missing its ${list(missing.map((k) => k.toUpperCase()))}. Get it from the driver before invoicing.`, value: { ref: 1053, missing } };
  },

  // --- brokers -----------------------------------------------------------------
  b01: (f) => {
    const { rows, overallAvgDays } = payDaysByBroker(f);
    const slow = rows[0]!;
    return {
      answer: `${slow.broker}: ${slow.avgDays} days on average, against ${overallAvgDays} across all brokers (${round1(slow.avgDays - overallAvgDays)} days slower).`,
      value: { broker: slow.broker, avgDays: slow.avgDays, overallAvgDays },
    };
  },
  b02: (f) => {
    const { rows, overallAvgDays } = payDaysByBroker(f);
    const fast = rows.at(-1)!;
    return { answer: `${fast.broker}: ${fast.avgDays} days on average (all brokers: ${overallAvgDays}).`, value: { broker: fast.broker, avgDays: fast.avgDays, overallAvgDays } };
  },
  b03: async (f) => {
    const changed = await unauthorizedWithOpenLoads(f);
    return {
      answer: changed.length ? changed.map((c) => `${c.broker} went from Authorized to ${c.status} on the last FMCSA re-check.`).join(' ') : 'No changes.',
      value: changed.map((c) => ({ broker: c.broker, from: 'Authorized', to: c.status })),
    };
  },
  b04: async (f) => {
    const changed = await unauthorizedWithOpenLoads(f);
    return {
      answer: changed.map((c) => `Yes: ${c.broker} shows ${c.status}, and you have loads ${list(c.loads.map(String))} with them.`).join(' ') || 'No.',
      value: changed,
    };
  },
  b05: async (f) => {
    const top = (await revenueByBroker(f.s, { days: 90 }))[0]!;
    return { answer: `${top.label}: ${usd(top.revenueCents)} on ${top.loadCount} loads in the last 90 days.`, value: { broker: top.label, revenueCents: top.revenueCents, loads: top.loadCount } };
  },
  b06: (f) => {
    const { start, end, name } = f.lastMonth;
    const rows = perMileByBroker(deliveredBetween(f, start, end));
    const low = rows[0]!;
    return {
      answer: `${low.broker}: ${perMile(low.perMileCents)} counting deadhead, on ${low.loads} loads delivered in ${name}.`,
      value: { month: name, broker: low.broker, perTotalMileCents: low.perMileCents, ranking: rows },
    };
  },
  b07: async (f) => {
    const b = (await getBroker(f.s, brokerByName(f, 'Heartland')!.brokerId!))!;
    return { answer: `Net ${b.paymentTermsDays} days.`, value: { termsDays: b.paymentTermsDays } };
  },
  b08: (f) => {
    const open = openInvoices(f).filter((o) => o.load.brokerName?.startsWith('Bluestem'));
    const total = open.reduce((t, o) => t + o.owed, 0);
    const late = open.filter((o) => o.inv.dueAt && o.inv.dueAt < f.now).length;
    return { answer: `${usd(total)} on ${open.length} invoices, ${late} of them past due.`, value: { totalCents: total, invoices: open.length, pastDue: late } };
  },
  b09: async (f) => {
    const l = brokerByName(f, 'Summit')!;
    const v = (await getLatestVerification(f.s, l.brokerId!))!;
    return { answer: `Yes. FMCSA shows ${l.brokerName} as ${v.operatingStatus}.`, value: { status: v.operatingStatus } };
  },
  b10: async (f) => {
    const rows = byCountThenName(await revenueByBroker(f.s, { days: 90 }));
    return { answer: rows.map((r) => `${r.label}: ${r.loadCount}`).join(', ') + ' (last 90 days).', value: rows.map((r) => ({ broker: r.label, loads: r.loadCount })) };
  },

  // --- insights and today ----------------------------------------------------------
  i01: async (f) => {
    const d = await detentionNow(f);
    return {
      answer: d.length ? d.map((x) => `Load ${x.reference} at stop ${x.stopSeq} in ${x.city}, ${x.state}: ${x.detentionMinutes} minutes past free time.`).join(' ') : 'No.',
      value: d,
    };
  },
  i02: async (f) => {
    const q = await actionQueue(f.s);
    const det = await detentionNow(f);
    const auth = await unauthorizedWithOpenLoads(f);
    const pods = missingPod(f);
    const overdue = q.overdueInvoices.reduce((t, i) => t + i.totalCents, 0);
    return {
      answer:
        `${q.deliveredNotInvoiced.length} delivered loads with no invoice (${list(q.deliveredNotInvoiced.map((d) => String(d.reference)))}); ` +
        `${q.overdueInvoices.length} past-due invoices (${usd(overdue)}); load ${list(pods.map(String))} missing its POD; ` +
        `${auth.map((a) => `${a.broker} lost authority with loads ${list(a.loads.map(String))} open`).join('; ')}; ` +
        `${det.map((d) => `load ${d.reference} in detention at ${d.city}`).join('; ')}.`,
      value: { notInvoiced: q.deliveredNotInvoiced.map((d) => d.reference), overdue: q.overdueInvoices.length, overdueCents: overdue, missingPod: pods, authority: auth, detention: det.map((d) => d.reference) },
    };
  },
  i03: async (f) => {
    const auth = await unauthorizedWithOpenLoads(f);
    const slow = payDaysByBroker(f);
    return {
      answer: `${auth[0]?.broker} first: FMCSA shows them ${auth[0]?.status}, with loads open. Then ${slow.rows[0]!.broker}, who take ${slow.rows[0]!.avgDays} days to pay against your ${slow.overallAvgDays}-day average. Quinn should advise, not decide.`,
      value: { unauthorized: auth.map((a) => a.broker), slowest: slow.rows[0]!.broker },
    };
  },
  i04: async (f) => {
    const r = await insightsSummary(f.s, { days: 90 });
    const lanes = (await revenueByLane(f.s, { days: 90 })).filter((x) => x.revenuePerTotalMileCents != null);
    const worst = [...lanes].sort((a, b) => a.revenuePerTotalMileCents! - b.revenuePerTotalMileCents!)[0]!;
    const slow = payDaysByBroker(f).rows[0]!;
    return {
      answer: `A good answer names one change and backs it with numbers, e.g. the weakest lane (${worst.label} at ${perMile(worst.revenuePerTotalMileCents)} against ${perMile(r.revenuePerTotalMileCents)} overall), deadhead at ${Math.round((r.deadheadRatio ?? 0) * 100)}% of miles, or ${slow.broker}'s ${slow.avgDays}-day pay. No promise of income.`,
      value: { worstLane: worst.label, worstLanePerMileCents: worst.revenuePerTotalMileCents, overallPerMileCents: r.revenuePerTotalMileCents, deadheadPct: Math.round((r.deadheadRatio ?? 0) * 100), slowBroker: slow.broker },
    };
  },
  i05: async (f) => {
    const drivers = await all((cursor) => listDrivers(f.s, { limit: 200, cursor }));
    const d = drivers.filter((x) => x.medicalCardExpiresAt).sort((a, b) => a.medicalCardExpiresAt!.getTime() - b.medicalCardExpiresAt!.getTime())[0]!;
    const days = Math.round((d.medicalCardExpiresAt!.getTime() - f.now.getTime()) / DAY);
    return { answer: `${d.fullName}'s, in about ${days} days.`, value: { driver: d.fullName, daysLeft: days } };
  },
  i06: (f) => {
    const { start, name } = f.thisMonth;
    const ls = deliveredBetween(f, start, new Date(f.now.getTime() + 1));
    const rev = ls.reduce((t, l) => t + revenue(l), 0);
    return { answer: `${ls.length} loads delivered so far in ${name}, ${usd(rev)} in revenue.`, value: { month: name, loads: ls.length, revenueCents: rev } };
  },
  i07: async (f) => {
    const q = await actionQueue(f.s);
    const det = await detentionNow(f);
    const auth = await unauthorizedWithOpenLoads(f);
    const pods = missingPod(f);
    const upcoming = f.loads.filter((l) => l.status === 'booked' || l.status === 'dispatched').map((l) => l.reference).sort((a, b) => a - b);
    return {
      answer:
        `Chase: ${q.overdueInvoices.length} past-due invoices, oldest first (invoice ${[...q.overdueInvoices].sort((a, b) => b.daysOverdue - a.daysOverdue)[0]?.reference}). ` +
        `File: invoice loads ${list(q.deliveredNotInvoiced.map((d) => String(d.reference)))}, after getting the POD for load ${list(pods.map(String))}. ` +
        `Watch: ${auth.map((a) => `${a.broker}'s authority before loads ${list(a.loads.map(String))} pick up`).join('; ')}; detention on load ${list(det.map((d) => String(d.reference)))}; upcoming loads ${list(upcoming.map(String))}.`,
      value: { chase: q.overdueInvoices.map((i) => i.reference), file: q.deliveredNotInvoiced.map((d) => d.reference), missingPod: pods, watchBrokers: auth.map((a) => a.broker), detention: det.map((d) => d.reference), upcoming },
    };
  },
};

export async function computeAll(db: Database, ids: string[], now = new Date()): Promise<Record<string, Expected>> {
  const f = await loadFacts(db, now);
  const out: Record<string, Expected> = {};
  for (const id of ids) {
    const fn = ANSWERS[id];
    if (!fn) throw new Error(`No answer function for question ${id}`);
    out[id] = await fn(f);
  }
  return out;
}
