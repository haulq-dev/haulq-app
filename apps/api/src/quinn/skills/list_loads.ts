/** Wraps `listLoads`: the load list, newest first, with filters. */

import { listLoads } from '@haulq/db';
import { z } from 'zod';
import { compactLoad } from './shape.ts';
import { ALL_PLANS, defineSkill, OFFICE_ROLES } from './types.ts';

const STATUSES = [
  'prospect', 'quoted', 'booked', 'dispatched', 'in_transit', 'delivered', 'invoiced', 'paid', 'cancelled',
] as const;

export default defineSkill({
  name: 'list_loads',
  description:
    'Loads, newest first: reference, status, broker, origin, destination, pickup, delivery, rate, miles, truck ' +
    'and driver. Filter by status and/or search (matches broker name, broker load number or reference). ' +
    'Returns nextCursor when there are more.',
  input: z.object({
    status: z.array(z.enum(STATUSES)).nullable().describe('Only these statuses. Null for all.'),
    search: z.string().nullable().describe('Broker name, broker load number or load reference. Null for none.'),
    limit: z.number().int().min(1).max(50).describe('Most loads to return, 1-50. Use 20 unless the user wants more or fewer.'),
    cursor: z.string().nullable().describe('nextCursor from a previous call, for the next page. Null for the first.'),
  }),
  roles: OFFICE_ROLES,
  plans: ALL_PLANS,
  mode: 'read',
  status: 'Looking through loads…',
  async run(s, input) {
    const page = await listLoads(s, {
      status: input.status ?? undefined,
      search: input.search ?? undefined,
      limit: input.limit,
      cursor: input.cursor ?? undefined,
    });
    return { loads: page.items.map(compactLoad), nextCursor: page.nextCursor };
  },
});
