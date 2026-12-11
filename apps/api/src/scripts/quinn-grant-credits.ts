#!/usr/bin/env node
/**
 * Give one org Quinn credits by hand: a demo company, a comp, a goodwill fix.
 *
 *   pnpm --filter @haulq/api quinn:grant-credits --org <orgId> --credits 1000 --note "Live demo"
 *   ...same... --apply                        # writes; without it, a dry run
 *   ...same... --expires-days 30              # optional; default never expires
 *
 * Writes one `adjustment` lot and its ledger line through `grantCredits`, the
 * same path every other grant takes, so the balance, the cost report and the
 * audit trail all see it. Credits are 1 cent of our AI cost each, so 1,000 is
 * at most $10 of model spend. One grant is capped at 20,000.
 *
 * Runs against whatever DATABASE_URL is set: in the Render Shell, production.
 */

import { closeDatabase, creditBalance, createDatabase, getOrg, grantCredits, scope } from '@haulq/db';
import { randomUUID } from 'node:crypto';
import { loadEnv } from '../env.ts';

const MAX_CREDITS = 20_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const orgId = arg('org') ?? '';
  const credits = Number(arg('credits'));
  const note = arg('note')?.trim();
  const expiresDays = arg('expires-days');

  if (!UUID.test(orgId)) throw new Error('Pass --org <orgId> (a UUID).');
  if (!Number.isInteger(credits) || credits <= 0 || credits > MAX_CREDITS) {
    throw new Error(`Pass --credits as a whole number from 1 to ${MAX_CREDITS.toLocaleString('en-US')}.`);
  }
  if (!note) throw new Error('Pass --note "why", so the ledger says what this grant was for.');
  let expiresAt: Date | undefined;
  if (expiresDays !== undefined) {
    const days = Number(expiresDays);
    if (!Number.isInteger(days) || days <= 0) throw new Error('--expires-days must be a positive whole number.');
    expiresAt = new Date(Date.now() + days * 86_400_000);
  }

  const env = loadEnv();
  const db = createDatabase({ url: env.DATABASE_URL, max: 2 });
  try {
    const s = scope(db, { orgId, actor: { type: 'system', name: 'quinn-grant-credits' }, correlationId: randomUUID() });
    const org = await getOrg(s);
    if (!org) throw new Error(`No org ${orgId}.`);
    const before = await creditBalance(s);
    const when = expiresAt ? `expiring ${expiresAt.toISOString().slice(0, 10)}` : 'never expiring';
    console.log(`${org.name} (${org.status}) has ${before.available.toLocaleString('en-US')} credits.`);

    if (!apply) {
      console.log(`Would add ${credits.toLocaleString('en-US')} credits, ${when}, note "${note}".`);
      console.log('Dry run: nothing was written. Run again with --apply to grant.');
      return;
    }
    await grantCredits(s, { source: 'adjustment', credits, note, ...(expiresAt ? { expiresAt } : {}) });
    const after = await creditBalance(s);
    console.log(`Added ${credits.toLocaleString('en-US')} credits, ${when}. Now ${after.available.toLocaleString('en-US')}.`);
  } finally {
    await closeDatabase(db);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
