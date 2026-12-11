/** Wraps `listInvoices`: invoices, newest first. */

import { listInvoices } from '@haulq/db';
import { z } from 'zod';
import { dollars, iso, resolveLoad } from './shape.ts';
import { ALL_PLANS, defineSkill, OFFICE_ROLES } from './types.ts';

export default defineSkill({
  name: 'list_invoices',
  description:
    'Invoices, newest first: reference, status (draft, sent, paid, void), total, due date, sent and paid ' +
    'dates, days past due, and the load id. Filter by status or by load.',
  input: z.object({
    status: z.array(z.enum(['draft', 'sent', 'paid', 'void'])).nullable().describe('Only these statuses. Null for all.'),
    load: z.string().nullable().describe('Only the invoice for this load (reference number or id). Null for all.'),
    limit: z.number().int().min(1).max(50).nullable().describe('Most invoices to return, 1-50. Null for 20.'),
    cursor: z.string().nullable().describe('nextCursor from a previous call. Null for the first page.'),
  }),
  roles: OFFICE_ROLES,
  plans: ALL_PLANS,
  mode: 'read',
  status: 'Checking invoices…',
  async run(s, input) {
    const loadId = input.load ? (await resolveLoad(s, input.load)).id : undefined;
    const page = await listInvoices(s, {
      status: input.status ?? undefined,
      loadId,
      limit: input.limit ?? 20,
      cursor: input.cursor ?? undefined,
    });
    const now = Date.now();
    return {
      invoices: page.items.map((i) => ({
        id: i.id,
        reference: i.reference,
        status: i.status,
        totalUsd: dollars(i.totalAmount),
        dueAt: iso(i.dueAt),
        sentAt: iso(i.sentAt),
        paidAt: iso(i.paidAt),
        daysPastDue:
          i.status === 'sent' && i.dueAt && i.dueAt.getTime() < now
            ? Math.floor((now - i.dueAt.getTime()) / 86_400_000)
            : null,
        loadId: i.loadId,
      })),
      nextCursor: page.nextCursor,
    };
  },
});
