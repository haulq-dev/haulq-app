/** Wraps `getLoad` (via reference lookup): one load with its stops. */

import { z } from 'zod';
import { detailedLoad, loadRefInput, resolveLoad } from './shape.ts';
import { ALL_PLANS, defineSkill, OFFICE_ROLES } from './types.ts';

export default defineSkill({
  name: 'get_load',
  description:
    'Everything about one load: status, broker, rate, miles, equipment, truck, driver, key dates and every ' +
    'stop with its window and arrival/departure times.',
  input: z.object({ load: loadRefInput }),
  roles: OFFICE_ROLES,
  plans: ALL_PLANS,
  mode: 'read',
  status: 'Pulling up the load…',
  async run(s, input) {
    return detailedLoad(await resolveLoad(s, input.load));
  },
});
