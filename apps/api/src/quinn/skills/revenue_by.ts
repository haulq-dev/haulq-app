/** Wraps `revenueByBroker`, `revenueByLane` and `revenueByTruck`. */

import { revenueByBroker, revenueByLane, revenueByTruck } from '@haulq/db';
import { z } from 'zod';
import { dollars, periodInput, resolvePeriod } from './shape.ts';
import { ALL_PLANS, defineSkill, OFFICE_ROLES } from './types.ts';

const BY = { broker: revenueByBroker, lane: revenueByLane, truck: revenueByTruck } as const;

export default defineSkill({
  name: 'revenue_by',
  description:
    'Revenue for delivered loads grouped by broker, lane or truck, highest revenue first, with load count, ' +
    'miles and revenue per total mile for each. Use for "which broker pays best per mile", "my top lanes", ' +
    '"which truck earned the most".',
  input: z.object({
    by: z.enum(['broker', 'lane', 'truck']).describe('What to group by.'),
    period: periodInput,
    limit: z.number().int().min(1).max(50).describe('Most rows to return, 1-50. Use 10 unless the user wants more or fewer.'),
  }),
  roles: OFFICE_ROLES,
  plans: ALL_PLANS,
  mode: 'read',
  status: 'Breaking down revenue…',
  async run(s, input) {
    const period = resolvePeriod(input.period);
    const rows = await BY[input.by](s, { ...period, limit: input.limit });
    return {
      groupedBy: input.by,
      period: period.label,
      rows: rows.map((r) => ({
        label: r.label,
        loadCount: r.loadCount,
        revenueUsd: dollars(r.revenueCents),
        totalMiles: r.totalMiles,
        revenuePerTotalMileUsd: dollars(r.revenuePerTotalMileCents),
        basis: r.basis,
      })),
    };
  },
});
