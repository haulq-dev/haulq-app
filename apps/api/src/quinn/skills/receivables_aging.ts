/** Wraps `receivablesAging`: money owed on sent invoices, by how late it is. */

import { receivablesAging } from '@haulq/db';
import { z } from 'zod';
import { dollars } from './shape.ts';
import { ALL_PLANS, defineSkill, OFFICE_ROLES } from './types.ts';

export default defineSkill({
  name: 'receivables_aging',
  description:
    'Money still owed on sent, unpaid invoices, in buckets: current, 1-30, 31-60, 61-90 and over 90 days ' +
    'past due, with count and total for each. Use for "who owes me", "how much is past due".',
  input: z.object({}),
  roles: OFFICE_ROLES,
  plans: ALL_PLANS,
  mode: 'read',
  status: 'Checking what you\'re owed…',
  async run(s) {
    const buckets = await receivablesAging(s);
    return {
      buckets: buckets.map((b) => ({ bucket: b.bucket, count: b.count, totalUsd: dollars(b.totalCents) })),
      totalOwedUsd: dollars(buckets.reduce((sum, b) => sum + b.totalCents, 0)),
    };
  },
});
