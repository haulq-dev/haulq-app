/** Wraps `lineItemTotals`: what was billed by charge type (linehaul, detention, lumper...). */

import { lineItemTotals } from '@haulq/db';
import { z } from 'zod';
import { dollars, periodInput, resolvePeriod } from './shape.ts';
import { ALL_PLANS, defineSkill, OFFICE_ROLES } from './types.ts';

export default defineSkill({
  name: 'invoice_charges',
  description:
    'Billed charges by type on invoices created in a window (void invoices left out): linehaul, detention, ' +
    'lumper, layover, fuel and so on, with the total, how many invoices carried it and their load references. ' +
    'Use for "how much detention did I bill", "what did I charge in accessorials".',
  input: z.object({ period: periodInput }),
  roles: OFFICE_ROLES,
  plans: ALL_PLANS,
  mode: 'read',
  status: 'Adding up charges…',
  async run(s, input) {
    const period = resolvePeriod(input.period);
    const from = period.from ?? new Date(Date.now() - period.days! * 86_400_000);
    const rows = await lineItemTotals(s, { from, to: period.to ?? new Date() });
    return {
      period: period.label,
      charges: rows.map((r) => ({
        code: r.code,
        totalUsd: dollars(r.totalCents),
        invoiceCount: r.invoiceCount,
        loadReferences: r.loadReferences.slice(0, 30),
      })),
    };
  },
});
