#!/usr/bin/env node
/**
 * Fill an empty live demo org with the Sample Trucking Co. data, so Quinn has
 * loads, brokers, invoices and payments to answer about.
 *
 *   pnpm --filter @haulq/api quinn:fill-demo --org <orgId>           # dry run
 *   pnpm --filter @haulq/api quinn:fill-demo --org <orgId> --apply   # writes
 *
 * The same data as the local demo (`seed-quinn-sample.ts`): 3 trucks, 3
 * drivers, 6 brokers, about 60 loads over the last months with invoices,
 * payments and documents, dated relative to now. All contacts are
 * `.example` addresses and 555 phone numbers, so nothing it writes can reach
 * a real person. Document rows have no file behind them, so opening one shows
 * a missing file.
 *
 * Refuses an org that has any loads, brokers, trucks, drivers or invoices:
 * it is for an empty demo org, never one with real work in it. The whole fill
 * runs in one transaction. A dry run does all of it, reports what it made,
 * and rolls it back.
 *
 * Runs against whatever DATABASE_URL is set: in the Render Shell, production.
 */

import { closeDatabase, createDatabase, getOrg, scope, type Database } from '@haulq/db';
import { fillQuinnSample, orgContentCounts } from '@haulq/db/quinn-sample';
import { randomUUID } from 'node:crypto';
import { loadEnv } from '../env.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class DryRun extends Error {}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const orgId = arg('org') ?? '';
  if (!UUID.test(orgId)) throw new Error('Pass --org <orgId> (a UUID).');

  const env = loadEnv();
  const db = createDatabase({ url: env.DATABASE_URL, max: 2 });
  try {
    const s = scope(db, { orgId, actor: { type: 'system', name: 'quinn-fill-demo' }, correlationId: randomUUID() });
    const org = await getOrg(s);
    if (!org) throw new Error(`No org ${orgId}.`);
    const have = await orgContentCounts(db, orgId);
    const nonEmpty = Object.entries(have).filter(([, n]) => n > 0);
    if (nonEmpty.length > 0) {
      throw new Error(
        `${org.name} isn't empty (${nonEmpty.map(([k, n]) => `${n} ${k}`).join(', ')}). ` +
          'This only fills an empty demo org; nothing was written.',
      );
    }
    console.log(`${org.name} (${org.status}) is empty.`);

    let made: Record<string, number> = {};
    let result: Awaited<ReturnType<typeof fillQuinnSample>> | undefined;
    try {
      await db.transaction(async (tx) => {
        result = await fillQuinnSample(tx as unknown as Database, orgId);
        made = await orgContentCounts(tx as unknown as Database, orgId);
        if (!apply) throw new DryRun();
      });
    } catch (err) {
      if (!(err instanceof DryRun)) throw err;
    }

    const summary = Object.entries(made).map(([k, n]) => `${n} ${k}`).join(', ');
    if (!apply) {
      console.log(`Would add ${summary}.`);
      console.log('Dry run: nothing was written. Run again with --apply to fill it.');
      return;
    }
    console.log(`Added ${summary}.`);
    if (result) console.log(`Nudge loads: ${JSON.stringify(result.refs)}`);
  } finally {
    await closeDatabase(db);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
