/**
 * Releases credit holds left active for 10 minutes. QUINN_BUILD_PLAN.md 1.3.
 *
 * A live question settles its hold in seconds. A hold that old means the
 * process answering it died, and without this the org's credits would stay
 * reserved forever. Runs once a minute while `QUINN_ENABLED` is on.
 */

import { sweepStaleHolds } from '@haulq/db';
import type { FastifyInstance } from 'fastify';

export const STALE_HOLD_MINUTES = 10;

export function startQuinnHoldSweeper(app: FastifyInstance, intervalMs = 60_000): void {
  const timer = setInterval(() => {
    sweepStaleHolds(app.db, STALE_HOLD_MINUTES)
      .then((n) => {
        if (n > 0) app.log.warn({ released: n }, 'quinn: released stale credit holds');
      })
      .catch((err: unknown) => app.log.error({ err }, 'quinn: hold sweep failed'));
  }, intervalMs);
  timer.unref();
  app.addHook('onClose', async () => clearInterval(timer));
}
