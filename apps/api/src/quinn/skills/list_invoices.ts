/** Wraps `listInvoices`: invoices, newest first. */

import { listInvoices, loadLabels, paidSoFarByInvoice } from '@haulq/db';
import { z } from 'zod';
import { dollars, iso, resolveLoad } from './shape.ts';
import { ALL_PLANS, defineSkill, OFFICE_ROLES } from './types.ts';

export default defineSkill({
  name: 'list_invoices',
  description:
    'Invoices, newest first: reference, status (draft, sent, paid, void), total, due date, sent and paid ' +
    'dates, days past due, the load reference and broker, and payments received so far with the balance left. ' +
    'A sent invoice with some money received and a balance left was partially paid (short-paid). ' +
    'Filter by status or by load.',
  input: z.object({
    status: z.array(z.enum(['draft', 'sent', 'paid', 'void'])).nullable().describe('Only these statuses. Null for all.'),
    load: z.string().nullable().describe('Only the invoice for this load (reference number or id). Null for all.'),
    limit: z.number().int().min(1).max(50).describe('Most invoices to return, 1-50. Use 20 unless the user wants more or fewer.'),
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
      limit: input.limit,
      cursor: input.cursor ?? undefined,
    });
    const now = Date.now();
    const [paid, labels] = await Promise.all([
      paidSoFarByInvoice(s, page.items.map((i) => i.id)),
      loadLabels(s, [...new Set(page.items.map((i) => i.loadId))]),
    ]);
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
        loadReference: labels.get(i.loadId)?.reference ?? null,
        broker: labels.get(i.loadId)?.brokerName ?? null,
        paidSoFarUsd: dollars(paid.get(i.id) ?? 0),
        balanceUsd: i.status === 'void' ? 0 : dollars(Number(i.totalAmount) - (paid.get(i.id) ?? 0)),
      })),
      nextCursor: page.nextCursor,
    };
  },
});
