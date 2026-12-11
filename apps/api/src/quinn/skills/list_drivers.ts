/** Wraps `listDrivers`: drivers and when their CDL and medical card run out. */

import { listDrivers } from '@haulq/db';
import { z } from 'zod';
import { isoDate } from './shape.ts';
import { ALL_PLANS, defineSkill, OFFICE_ROLES } from './types.ts';

const DAY = 86_400_000;

export default defineSkill({
  name: 'list_drivers',
  description:
    'Drivers on file, soonest expiring credential first: CDL state and expiry, medical card expiry, and days ' +
    'left on each (negative means expired). Use for "whose medical card runs out first", "any CDLs expiring".',
  input: z.object({}),
  roles: OFFICE_ROLES,
  plans: ALL_PLANS,
  mode: 'read',
  status: 'Checking drivers…',
  async run(s) {
    const page = await listDrivers(s, { limit: 100 });
    const now = Date.now();
    const daysLeft = (d: Date | null) => (d ? Math.floor((d.getTime() - now) / DAY) : null);
    const rows = page.items.map((d) => ({
      name: d.fullName,
      cdlState: d.cdlState,
      cdlExpiresAt: isoDate(d.cdlExpiresAt),
      cdlDaysLeft: daysLeft(d.cdlExpiresAt),
      medicalCardExpiresAt: isoDate(d.medicalCardExpiresAt),
      medicalCardDaysLeft: daysLeft(d.medicalCardExpiresAt),
    }));
    const soonest = (r: (typeof rows)[number]) =>
      Math.min(r.cdlDaysLeft ?? Infinity, r.medicalCardDaysLeft ?? Infinity);
    return { drivers: rows.sort((a, b) => soonest(a) - soonest(b)), more: page.nextCursor !== null };
  },
});
