/** Wraps `receivablesAging`: money owed on sent invoices, by how late it is. */

import { openBalanceByBroker, openBalanceSummary, receivablesAging } from '@haulq/db';
import { z } from 'zod';
import { dollars } from './shape.ts';
import { ALL_PLANS, defineSkill, OFFICE_ROLES } from './types.ts';

export default defineSkill({
  name: 'receivables_aging',
  description:
    'Money still owed on sent, unpaid invoices, in buckets: current, 1-30, 31-60, 61-90 and over 90 days ' +
    'past due, with count and invoice total for each, plus what is still owed after partial payments, ' +
    'overall and for past-due invoices, and byBroker: each broker\'s still-owed balance, its past-due part ' +
    'and the next due date of its invoices not yet due. Quote these totals; don\'t add up or net invoices yourself. ' +
    'Use for "who owes me", "how much is past due".',
  input: z.object({}),
  roles: OFFICE_ROLES,
  plans: ALL_PLANS,
  mode: 'read',
  status: 'Checking what you\'re owed…',
  async run(s) {
    const [buckets, open, perBroker] = await Promise.all([receivablesAging(s), openBalanceSummary(s), openBalanceByBroker(s)]);
    return {
      // Buckets are invoice totals. Partial payments are only in the lines below.
      buckets: buckets.map((b) => ({ bucket: b.bucket, count: b.count, invoiceTotalUsd: dollars(b.totalCents) })),
      sentUnpaidInvoices: open.invoiceCount,
      invoiceTotalsUsd: dollars(open.billedCents),
      partialPaymentsReceivedUsd: dollars(open.paidSoFarCents),
      partiallyPaidInvoices: open.partiallyPaidCount,
      stillOwedUsd: dollars(open.owedCents),
      pastDue: {
        invoices: open.pastDue.invoiceCount,
        invoiceTotalUsd: dollars(open.pastDue.billedCents),
        stillOwedUsd: dollars(open.pastDue.owedCents),
      },
      notYetDue: {
        invoices: open.invoiceCount - open.pastDue.invoiceCount,
        invoiceTotalUsd: dollars(open.billedCents - open.pastDue.billedCents),
        stillOwedUsd: dollars(open.owedCents - open.pastDue.owedCents),
      },
      // Largest balance first. Per-broker lines come from here, never from adding invoices up.
      byBroker: perBroker.map((b) => ({
        broker: b.brokerName ?? 'No broker',
        invoices: b.invoiceCount,
        stillOwedUsd: dollars(b.owedCents),
        pastDueInvoices: b.pastDueCount,
        pastDueStillOwedUsd: dollars(b.pastDueOwedCents),
        notYetDueStillOwedUsd: dollars(b.owedCents - b.pastDueOwedCents),
        nextDueDate: b.nextDueAt ? b.nextDueAt.slice(0, 10) : null,
      })),
    };
  },
});
