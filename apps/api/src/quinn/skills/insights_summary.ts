/** Wraps `insightsSummary`: revenue, miles and per-mile rates over a window. */

import { insightsSummary } from '@haulq/db';
import { z } from 'zod';
import { daysInput, dollars } from './shape.ts';
import { ALL_PLANS, defineSkill, OFFICE_ROLES } from './types.ts';

export default defineSkill({
  name: 'insights_summary',
  description:
    'Totals for delivered loads over a window: load count, revenue, loaded and deadhead miles, ' +
    'revenue per total mile and per loaded mile, deadhead share, and the carrier\'s cost per mile if set. ' +
    'Use for "how did we do this month", "what is my rate per mile", "how much deadhead".',
  input: z.object({ days: daysInput }),
  roles: OFFICE_ROLES,
  plans: ALL_PLANS,
  mode: 'read',
  status: 'Adding up your loads…',
  async run(s, input) {
    const r = await insightsSummary(s, { days: input.days ?? 90 });
    return {
      periodDays: r.periodDays,
      loadCount: r.loadCount,
      loadsWithFullMileage: r.measurableCount,
      revenueUsd: dollars(r.revenueCents),
      loadedMiles: r.loadedMiles,
      deadheadMiles: r.deadheadMiles,
      revenuePerTotalMileUsd: dollars(r.revenuePerTotalMileCents),
      revenuePerLoadedMileUsd: dollars(r.revenuePerLoadedMileCents),
      deadheadShare: r.deadheadRatio === null ? null : Math.round(r.deadheadRatio * 1000) / 1000,
      costPerMileUsd: dollars(r.costPerMileCents),
    };
  },
});
