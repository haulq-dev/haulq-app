/** Wraps `getBroker` plus `getLatestVerification`: who a broker is and their authority status. */

import { getLatestVerification } from '@haulq/db';
import { z } from 'zod';
import { iso, resolveBroker } from './shape.ts';
import { ALL_PLANS, defineSkill, OFFICE_ROLES } from './types.ts';

export default defineSkill({
  name: 'broker_check',
  description:
    'A broker on file: MC and DOT numbers, payment terms, whether the carrier blocked them, and the latest ' +
    'FMCSA authority check (operating status, legal name, when checked). Find the broker by name or id.',
  input: z.object({
    broker: z.string().min(1).describe('The broker\'s name (as on a load) or id.'),
  }),
  roles: OFFICE_ROLES,
  plans: ALL_PLANS,
  mode: 'read',
  status: 'Checking the broker…',
  async run(s, input) {
    const b = await resolveBroker(s, input.broker);
    const v = await getLatestVerification(s, b.id);
    return {
      broker: {
        id: b.id,
        name: b.name,
        mcNumber: b.mcNumber,
        usdotNumber: b.usdotNumber,
        paymentTermsDays: b.paymentTermsDays,
        blocked: b.blocked,
        blockedReason: b.blockedReason,
        lastLoadAt: iso(b.lastLoadAt),
      },
      latestAuthorityCheck: v
        ? { operatingStatus: v.operatingStatus, legalName: v.legalName, source: v.source, checkedAt: iso(v.checkedAt) }
        : null,
    };
  },
});
