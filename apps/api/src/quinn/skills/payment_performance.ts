/** Wraps `paymentPerformance`: how fast and how reliably invoices get paid. */

import { paymentPerformance } from '@haulq/db';
import { z } from 'zod';
import { daysInput } from './shape.ts';
import { ALL_PLANS, defineSkill, OFFICE_ROLES } from './types.ts';

export default defineSkill({
  name: 'payment_performance',
  description:
    'Across all brokers: invoices paid in the window, average days from sent to paid, how many were paid ' +
    'late, the late rate, and factoring rejections. Use for "how fast do I get paid". For money still owed, ' +
    'use receivables_aging.',
  input: z.object({ days: daysInput }),
  roles: OFFICE_ROLES,
  plans: ALL_PLANS,
  mode: 'read',
  status: 'Checking payment history…',
  async run(s, input) {
    const r = await paymentPerformance(s, { days: input.days ?? 90 });
    return {
      periodDays: r.periodDays,
      paidInvoiceCount: r.paidInvoiceCount,
      avgDaysToPayment: r.avgDaysToPayment === null ? null : Math.round(r.avgDaysToPayment * 10) / 10,
      paidLateCount: r.lateCount,
      lateRate: r.exceptionRate === null ? null : Math.round(r.exceptionRate * 1000) / 1000,
      factoringRejectedCount: r.factoringRejectedCount,
    };
  },
});
