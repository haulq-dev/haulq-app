/** Wraps `paymentsReceived`: the money that actually came in over a window. */

import { paymentsReceived } from '@haulq/db';
import { z } from 'zod';
import { dollars, iso, periodInput, resolvePeriod } from './shape.ts';
import { ALL_PLANS, defineSkill, OFFICE_ROLES } from './types.ts';

const MAX_ROWS = 40;

export default defineSkill({
  name: 'payments_received',
  description:
    'Payments received in a window: total dollars, count, and each payment with its date, amount, source ' +
    '(broker or factor), invoice and load reference, and broker. Use for "how much did I get paid last ' +
    'month", "what came in this week". Counts the money received, not invoice totals.',
  input: z.object({ period: periodInput }),
  roles: OFFICE_ROLES,
  plans: ALL_PLANS,
  mode: 'read',
  status: 'Adding up payments…',
  async run(s, input) {
    const period = resolvePeriod(input.period);
    const from = period.from ?? new Date(Date.now() - period.days! * 86_400_000);
    const rows = await paymentsReceived(s, { from, to: period.to ?? new Date() });
    return {
      period: period.label,
      paymentCount: rows.length,
      totalReceivedUsd: dollars(rows.reduce((t, r) => t + r.amountCents, 0)),
      payments: rows.slice(0, MAX_ROWS).map((r) => ({
        receivedAt: iso(r.receivedAt),
        amountUsd: dollars(r.amountCents),
        source: r.source,
        invoiceReference: r.invoiceReference,
        invoiceTotalUsd: dollars(r.invoiceTotalCents),
        loadReference: r.loadReference,
        broker: r.brokerName,
      })),
      truncated: rows.length > MAX_ROWS,
    };
  },
});
