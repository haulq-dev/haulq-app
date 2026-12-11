#!/usr/bin/env node
/**
 * Put the Quinn demo org (Sample Trucking Co.) back to its starting state.
 * QUINN_BUILD_PLAN.md, "Demo milestone". Run it before every recording or call.
 *
 *   pnpm --filter @haulq/api quinn:reset-demo            # 2,000 demo credits
 *   pnpm --filter @haulq/api quinn:reset-demo -- --credits 500
 *
 * Rebuilds the org from the seed (every date relative to now, so nudges and
 * detention fire), grants a comp `adjustment` lot, and prints the ids that
 * dev-header sign-in needs. Local test database only: it refuses anything
 * else, so it can never touch production or the App Review demo account.
 */

import { closeDatabase, createDatabase, grantCredits, testScope } from '@haulq/db';
import { seedQuinnSample } from '@haulq/db/quinn-sample';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const url = process.env['DATABASE_URL'];
  if (!url) throw new Error('Set DATABASE_URL to the local test database first.');
  const { testDatabaseProblem } = await import('@haulq/db/test-database-guard');
  const problem = testDatabaseProblem(process.env);
  if (problem) throw new Error(problem);

  const credits = Number(arg('credits') ?? '2000');
  const started = Date.now();
  const db = createDatabase({ url, max: 2 });
  try {
    const seed = await seedQuinnSample(db);
    const s = testScope(db, seed.orgId, { type: 'user', id: seed.ownerUserId });
    await grantCredits(s, { source: 'adjustment', credits, note: 'Quinn demo comp' });
    console.log(`Sample Trucking Co. reset in ${((Date.now() - started) / 1000).toFixed(1)}s with ${credits} credits.`);
    console.log(`orgId:  ${seed.orgId}`);
    console.log(`userId: ${seed.ownerUserId}`);
    console.log(
      `Dev sign-in (browser console on the web app):\n` +
        `localStorage.setItem('haulq.devSession', JSON.stringify({ userId: '${seed.ownerUserId}', orgId: '${seed.orgId}' }))`,
    );
  } finally {
    await closeDatabase(db);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
