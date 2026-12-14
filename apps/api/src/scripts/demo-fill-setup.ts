#!/usr/bin/env node
/**
 * Finish Setup on a demo org with made-up company details, so the Setup
 * screen and Account look like a real carrier's.
 *
 *   pnpm --filter @haulq/api demo:fill-setup --org <orgId>           # dry run
 *   pnpm --filter @haulq/api demo:fill-setup --org <orgId> --apply   # writes
 *
 * Fills, and only where empty (it never overwrites something a person typed):
 *   - the carrier profile: a legal name (when it is still just the org's
 *     name), DBA, MC and USDOT numbers, an address and a docs
 *     email. All invented; the docs email is a `.example` address.
 *   - each truck's dimensions and what it can carry (liftgate, dock high...).
 *   - operating facts it lacks, and marks them checked against the org's
 *     delivered loads, which ticks the last optional Setup step.
 *
 * Refuses any org whose name doesn't contain "demo": it writes invented
 * authority numbers, which must never land on a real carrier. Runs in one
 * transaction; a dry run does all of it, reports, and rolls it back.
 *
 * Runs against whatever DATABASE_URL is set: in the Render Shell, production.
 */

import {
  closeDatabase,
  createDatabase,
  getCarrierProfile,
  getOrg,
  listTrucks,
  loadCounts,
  markOperatingFactsReconciled,
  onboardingStatus,
  saveOperatingFacts,
  scope,
  updateCarrierProfile,
  updateTruck,
  type Database,
} from '@haulq/db';
import { randomUUID } from 'node:crypto';
import { loadEnv } from '../env.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class DryRun extends Error {}

const PROFILE = {
  legalName: 'Prairie Wind Freight LLC',
  mcNumber: '1048213',
  usdotNumber: '3891402',
  addressLine1: '2150 N Broadway',
  addressLine2: 'Suite 4',
  city: 'Wichita',
  state: 'KS',
  postalCode: '67214',
  customDocsEmail: 'docs@prairiewindfreight.example',
} as const;

/** One spec per truck, in label order, repeating if there are more trucks. */
const TRUCK_SPECS = [
  { maxLengthFt: 53, boxHeightIn: 110, boxWidthIn: 101, capabilities: { liftgate: true, palletJack: true, securementGear: true, dockHigh: false } },
  { maxLengthFt: 53, boxHeightIn: 110, boxWidthIn: 101, capabilities: { securementGear: true, dockHigh: true, twicCard: true } },
  { maxLengthFt: 48, boxHeightIn: 108, boxWidthIn: 100, capabilities: { securementGear: true, dockHigh: true, driverAssist: true } },
];

const FACTS = { costPerMileCents: 168, fixedWeeklyCostCents: 180_000, fuelCostPerGallonCents: 389, mpg: 7 };

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const empty = (v: unknown) => v === null || v === undefined || v === '';

async function main() {
  const apply = process.argv.includes('--apply');
  const orgId = arg('org') ?? '';
  if (!UUID.test(orgId)) throw new Error('Pass --org <orgId> (a UUID).');

  const env = loadEnv();
  const db = createDatabase({ url: env.DATABASE_URL, max: 2 });
  const did: string[] = [];
  let before = '';
  let after = '';
  try {
    try {
      await db.transaction(async (tx) => {
        const s = scope(tx as unknown as Database, { orgId, actor: { type: 'system', name: 'demo-fill-setup' }, correlationId: randomUUID() });
        const org = await getOrg(s);
        if (!org) throw new Error(`No org ${orgId}.`);
        if (!/demo/i.test(org.name)) {
          throw new Error(`${org.name} isn't a demo org (no "demo" in its name). Nothing was written.`);
        }
        const status0 = await onboardingStatus(s);
        before = status0.steps.map((x) => `${x.done ? '✓' : '·'} ${x.title}`).join('\n  ');

        // --- profile: only fields still empty --------------------------------
        const profile = await getCarrierProfile(s);
        if (!profile) throw new Error(`${org.name} has no carrier profile.`);
        const patch: Record<string, string> = {};
        if (empty(profile.legalName) || profile.legalName === org.name) {
          patch['legalName'] = PROFILE.legalName;
          if (empty(profile.dbaName)) patch['dbaName'] = org.name;
        }
        for (const k of ['mcNumber', 'usdotNumber', 'addressLine1', 'addressLine2', 'city', 'state', 'postalCode', 'customDocsEmail'] as const) {
          if (empty(profile[k])) patch[k] = PROFILE[k];
        }
        if (Object.keys(patch).length > 0) {
          await updateCarrierProfile(s, patch);
          did.push(`profile: ${Object.keys(patch).join(', ')}`);
        }

        // --- trucks ------------------------------------------------------------
        const trucks = (await listTrucks(s, { limit: 100 } as never)).items.sort((a, b) => a.label.localeCompare(b.label));
        for (const [i, t] of trucks.entries()) {
          const spec = TRUCK_SPECS[i % TRUCK_SPECS.length]!;
          const input: Parameters<typeof updateTruck>[2] = {};
          if (empty(t.maxLengthFt)) input.maxLengthFt = spec.maxLengthFt;
          if (empty(t.boxHeightIn)) input.boxHeightIn = spec.boxHeightIn;
          if (empty(t.boxWidthIn)) input.boxWidthIn = spec.boxWidthIn;
          // Nothing switched on yet: give it the spec's set.
          const caps = (t.capabilities ?? {}) as Record<string, boolean>;
          if (!Object.values(caps).some(Boolean)) input.capabilities = { ...caps, ...spec.capabilities };
          if (Object.keys(input).length > 0) {
            await updateTruck(s, t.id, input);
            did.push(`truck ${t.label}: ${Object.keys(input).join(', ')}`);
          }
        }

        // --- operating facts, then "checked against your loads" --------------
        const facts = (profile.operatingFacts ?? {}) as Record<string, unknown>;
        const missing = Object.fromEntries(Object.entries(FACTS).filter(([k]) => typeof facts[k] !== 'number'));
        if (Object.keys(missing).length > 0) {
          await saveOperatingFacts(s, missing, { completeForScoring: false });
          did.push(`operating facts: ${Object.keys(missing).join(', ')}`);
        }
        if (!profile.operatingFactsReconciledAt) {
          const counts = await loadCounts(s);
          const delivered = (counts['delivered'] ?? 0) + (counts['invoiced'] ?? 0) + (counts['paid'] ?? 0);
          // Only with loads to check against: "verified against 0 loads" is a false claim.
          if (delivered > 0) {
            await markOperatingFactsReconciled(s, { loadCount: delivered, periodDays: 90 });
            did.push(`costs marked checked against ${delivered} delivered loads`);
          } else {
            did.push('costs NOT marked checked: the org has no delivered loads (run quinn:fill-demo first)');
          }
        }

        const status1 = await onboardingStatus(s);
        after = status1.steps.map((x) => `${x.done ? '✓' : '·'} ${x.title}`).join('\n  ');
        console.log(`${org.name}`);
        if (!apply) throw new DryRun();
      });
    } catch (err) {
      if (!(err instanceof DryRun)) throw err;
    }

    console.log(`Setup before:\n  ${before}`);
    if (did.length === 0) {
      console.log('Nothing to fill: Setup is already complete. Nothing was written.');
      return;
    }
    console.log(`${apply ? 'Filled' : 'Would fill'}:\n  ${did.join('\n  ')}`);
    console.log(`Setup after:\n  ${after}`);
    if (!apply) console.log('Dry run: nothing was written. Run again with --apply to fill it.');
  } finally {
    await closeDatabase(db);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
