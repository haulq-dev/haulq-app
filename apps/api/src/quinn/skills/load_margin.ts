/** Wraps `loadMargin`: what one load made, per mile, and its invoice. */

import { loadMargin } from '@haulq/db';
import { z } from 'zod';
import { dollars, loadRefInput, resolveLoad } from './shape.ts';
import { ALL_PLANS, defineSkill, OFFICE_ROLES, SkillError } from './types.ts';

export default defineSkill({
  name: 'load_margin',
  description:
    'Revenue, miles and revenue per mile for one load, whether the figures are actual or expected, ' +
    'and its invoice status and total. Use for "what did load 1042 make".',
  input: z.object({ load: loadRefInput }),
  roles: OFFICE_ROLES,
  plans: ALL_PLANS,
  mode: 'read',
  status: 'Checking that load…',
  async run(s, input) {
    const load = await resolveLoad(s, input.load);
    const m = await loadMargin(s, load.id);
    if (!m) throw new SkillError(`No load "${input.load}" in this account.`);
    return {
      reference: m.reference,
      revenueUsd: dollars(m.revenueCents),
      loadedMiles: m.loadedMiles,
      deadheadMiles: m.deadheadMiles,
      revenuePerTotalMileUsd: dollars(m.revenuePerTotalMileCents),
      revenuePerLoadedMileUsd: dollars(m.revenuePerLoadedMileCents),
      basis: m.basis,
      invoiceStatus: m.invoiceStatus,
      invoiceTotalUsd: dollars(m.invoiceTotalCents),
    };
  },
});
