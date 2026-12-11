/**
 * Quinn's proactive suggestions. QUINN_BUILD_PLAN.md 1.6.
 *
 * Rules over data HaulQ already computes. **No model call**: showing a nudge
 * costs nothing, works at 0 credits, and cannot invent a number. Nothing here
 * writes; the tap-through is either a screen or a question the person sends.
 *
 * Ids are stable per underlying record, because dismiss and snooze are keyed
 * on them (`quinn_nudge_dismissals`):
 *
 *   uninvoiced:<loadId>          missing_pod:<loadId>
 *   overdue:<invoiceId>          the most recently due one, so a newly overdue
 *                                invoice brings a dismissed nudge back
 *   slow_broker:<brokerId>
 *   authority:<verificationId>   the check where the status changed
 *   detention:<stopId>
 *
 * `dollarsAtStake` is null when HaulQ has no figure (it stores no detention
 * rate). Those rank last; no number is made up for them.
 */

import {
  actionQueue,
  findDetentionCandidates,
  paidSoFarByInvoice,
  getLoad,
  listDocuments,
  listHiddenNudgeIds,
  listLoads,
  listVerifications,
  paymentPerformance,
  paymentSpeedByBroker,
  type LoadWithStops,
  type Scope,
} from '@haulq/db';
import { dollars } from './skills/shape.ts';

export const MAX_NUDGES = 3;
export const SNOOZE_DAYS = 3;
/** "Well above the org's": this many days slower, over at least this many paid invoices. */
export const SLOW_BROKER_EXTRA_DAYS = 10;
export const SLOW_BROKER_MIN_INVOICES = 3;

export type NudgeType =
  | 'uninvoiced'
  | 'overdue'
  | 'missing_pod'
  | 'slow_broker'
  | 'authority'
  | 'detention';

export type NudgeAction =
  /** Opens Quinn with the question filled in. Sending it is a normal paid question. */
  | { kind: 'ask'; label: string; question: string }
  /** Opens an existing web screen. */
  | { kind: 'link'; label: string; to: '/pay'; search: { newFor: string } }
  | { kind: 'link'; label: string; to: '/loads/$loadId'; params: { loadId: string } };

export interface Nudge {
  id: string;
  type: NudgeType;
  title: string;
  dollarsAtStake: number | null;
  action: NudgeAction;
}

const OPEN_STATUSES = ['booked', 'dispatched', 'in_transit'] as const;

const money = (cents: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100);

const loadCents = (l: LoadWithStops | undefined) => l?.actualRevenueAmount ?? l?.rateAmount ?? null;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

async function uninvoicedAndOverdue(s: Scope): Promise<Nudge[]> {
  const queue = await actionQueue(s);
  const nudges: Nudge[] = [];

  for (const row of queue.deliveredNotInvoiced) {
    const cents = loadCents(await getLoad(s, row.loadId));
    nudges.push({
      id: `uninvoiced:${row.loadId}`,
      type: 'uninvoiced',
      title: `Load ${row.reference} was delivered ${plural(row.daysSinceDelivered, 'day')} ago and has no invoice.`,
      dollarsAtStake: dollars(cents),
      action: { kind: 'link', label: 'Draft the invoice', to: '/pay', search: { newFor: row.loadId } },
    });
  }

  const overdue = queue.overdueInvoices;
  if (overdue.length > 0) {
    // Ordered by due date, so the last one is the most recently overdue.
    const newest = overdue[overdue.length - 1]!;
    // Still owed, not invoice totals: a partial payment comes off, so the
    // figure here matches what Quinn says when the nudge is tapped.
    const paid = await paidSoFarByInvoice(s, overdue.map((i) => i.invoiceId));
    const total = overdue.reduce((sum, i) => sum + i.totalCents - (paid.get(i.invoiceId) ?? 0), 0);
    const one = overdue.length === 1;
    nudges.push({
      id: `overdue:${newest.invoiceId}`,
      type: 'overdue',
      title: one
        ? `Invoice ${newest.reference} is past due, ${money(total)}.`
        : `${overdue.length} invoices are past due, ${money(total)} still owed.`,
      dollarsAtStake: dollars(total),
      action: {
        kind: 'ask',
        // Questions Quinn can answer today. Drafting reminders arrives with
        // the write skills in Phase 2 (QUINN_BUILD_PLAN.md 2.2).
        label: 'Who to chase',
        question: one
          ? `Invoice ${newest.reference} is past due. Who owes it, how late is it, and how fast does that broker usually pay?`
          : `Which of my ${overdue.length} past-due invoices should I chase first, and which brokers owe them?`,
      },
    });
  }

  return nudges;
}

/** Delivered (or billed, not yet paid) loads with no usable POD. */
async function missingPod(s: Scope): Promise<Nudge[]> {
  const page = await listLoads(s, { status: ['delivered', 'invoiced'], limit: 100 });
  const found = await Promise.all(
    page.items.map(async (load): Promise<Nudge | null> => {
      const pods = await listDocuments(s, { loadId: load.id, kind: 'pod', limit: 10 });
      if (pods.items.some((d) => d.status !== 'rejected' && d.status !== 'quarantined')) return null;
      return {
        id: `missing_pod:${load.id}`,
        type: 'missing_pod',
        title: `Load ${load.reference} is delivered but has no POD.`,
        dollarsAtStake: dollars(loadCents(load)),
        action: {
          kind: 'ask',
          label: 'Check its documents',
          question: `Load ${load.reference} is delivered but has no POD. Which documents are missing on it?`,
        },
      };
    }),
  );
  return found.filter((n): n is Nudge => n !== null);
}

async function slowBrokers(s: Scope): Promise<Nudge[]> {
  const { avgDaysToPayment: average } = await paymentPerformance(s);
  if (average === null) return [];
  return (await paymentSpeedByBroker(s))
    .filter(
      (b) => b.paidInvoiceCount >= SLOW_BROKER_MIN_INVOICES && b.avgDaysToPayment - average >= SLOW_BROKER_EXTRA_DAYS,
    )
    .map((b) => ({
      id: `slow_broker:${b.brokerId}`,
      type: 'slow_broker' as const,
      title: `${b.brokerName} pays ${plural(Math.round(b.avgDaysToPayment - average), 'day')} slower than your average.`,
      dollarsAtStake: b.openInvoiceCents > 0 ? dollars(b.openInvoiceCents) : null,
      action: {
        kind: 'ask' as const,
        label: 'Compare brokers',
        question: `${b.brokerName} pays slower than my average. Compare my brokers on how fast they pay and what they pay per mile.`,
      },
    }));
}

/**
 * Brokers with open loads whose latest authority check says something other
 * than it used to. A broker that is back to "Authorized" is not flagged.
 */
async function authorityChanges(s: Scope): Promise<Nudge[]> {
  const page = await listLoads(s, { status: [...OPEN_STATUSES], limit: 100 });
  const byBroker = new Map<string, LoadWithStops[]>();
  for (const l of page.items) {
    if (l.brokerId) byBroker.set(l.brokerId, [...(byBroker.get(l.brokerId) ?? []), l]);
  }

  const nudges: Nudge[] = [];
  for (const [brokerId, open] of byBroker) {
    // Newest first. A check with no status says nothing either way.
    const history = (await listVerifications(s, brokerId)).filter((v) => v.operatingStatus !== null);
    const current = history[0]?.operatingStatus;
    if (!current || current === 'Authorized') continue;
    const before = history.findIndex((v) => v.operatingStatus !== current);
    if (before === -1) continue;
    const changedCheck = history[before - 1]!;
    const loadsByRef = [...open].sort((a, b) => a.reference - b.reference);
    const refs = loadsByRef.map((l) => l.reference);
    const priced = loadsByRef.map(loadCents).filter((c): c is number => c !== null);
    const name = loadsByRef[0]!.brokerName ?? 'A broker';
    nudges.push({
      id: `authority:${changedCheck.id}`,
      type: 'authority',
      title: `${name} changed from "${history[before]!.operatingStatus}" to "${current}" with ${plural(refs.length, 'open load')} (${refs.join(', ')}).`,
      dollarsAtStake: priced.length ? dollars(priced.reduce((a, b) => a + b, 0)) : null,
      action: { kind: 'link', label: 'Open the broker check', to: '/loads/$loadId', params: { loadId: loadsByRef[0]!.id } },
    });
  }
  return nudges;
}

/** The detention alert loop's own rule: on site, past free time, not yet departed. */
async function detention(s: Scope): Promise<Nudge[]> {
  const candidates = await findDetentionCandidates(s.db, { orgId: s.ctx.orgId });
  return candidates.map((c) => ({
    id: `detention:${c.stopId}`,
    type: 'detention' as const,
    title: `Load ${c.reference} is ${plural(c.detentionMinutes, 'minute')} past free time at stop ${c.stopSeq} (${c.city}, ${c.state}).`,
    dollarsAtStake: null,
    action: {
      kind: 'ask' as const,
      label: 'Check it',
      question: `Load ${c.reference} is in detention at stop ${c.stopSeq} in ${c.city}, ${c.state}. How long has it been there, and who is the broker?`,
    },
  }));
}

/** Money first. No figure ranks last; ties settle by id so the order holds still. */
export function rankNudges(nudges: readonly Nudge[]): Nudge[] {
  return [...nudges].sort(
    (a, b) => (b.dollarsAtStake ?? -1) - (a.dollarsAtStake ?? -1) || a.id.localeCompare(b.id),
  );
}

/** Every nudge the rules produce for this carrier, ranked. */
export async function allNudges(s: Scope): Promise<Nudge[]> {
  const results = await Promise.all([
    uninvoicedAndOverdue(s),
    missingPod(s),
    slowBrokers(s),
    authorityChanges(s),
    detention(s),
  ]);
  return rankNudges(results.flat());
}

/** What one person sees: the top few they haven't dismissed or snoozed. */
export async function nudgesFor(s: Scope, userId: string): Promise<Nudge[]> {
  const [nudges, hidden] = await Promise.all([allNudges(s), listHiddenNudgeIds(s, userId)]);
  return nudges.filter((n) => !hidden.has(n.id)).slice(0, MAX_NUDGES);
}
