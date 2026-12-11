/** Wraps `findDetentionCandidates` for one carrier: trucks sitting past free time right now. */

import { findDetentionCandidates } from '@haulq/db';
import { z } from 'zod';
import { iso } from './shape.ts';
import { ALL_PLANS, defineSkill, OFFICE_ROLES } from './types.ts';

export default defineSkill({
  name: 'detention_now',
  description:
    'Trucks on site right now past the broker\'s free time (detention): load reference, stop number and city, ' +
    'when the truck arrived, minutes on site and minutes into detention. Empty when none. ' +
    'Use for "is anyone in detention", and with get_load when asked where a load is.',
  input: z.object({}),
  roles: OFFICE_ROLES,
  plans: ALL_PLANS,
  mode: 'read',
  status: 'Checking for detention…',
  async run(s) {
    const rows = await findDetentionCandidates(s.db, { orgId: s.ctx.orgId });
    const now = Date.now();
    return {
      inDetention: rows.map((r) => ({
        loadReference: r.reference,
        stop: r.stopSeq,
        city: `${r.city}, ${r.state}`,
        arrivedAt: iso(r.arrivedAt),
        minutesOnSite: Math.round((now - r.arrivedAt.getTime()) / 60_000),
        minutesIntoDetention: r.detentionMinutes,
      })),
    };
  },
});
