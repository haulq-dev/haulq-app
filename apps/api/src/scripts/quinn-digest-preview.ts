#!/usr/bin/env node
/**
 * Build this week's "What Quinn noticed" email for the demo org and save it as
 * an HTML file instead of sending it. QUINN_BUILD_PLAN.md, demo step 4.
 *
 *   pnpm --filter @haulq/api quinn:reset-demo        # first, once per demo
 *   pnpm --filter @haulq/api quinn:digest-preview    # writes quinn-digest-preview.html
 *
 * Runs the real digest path (`sendDigest`): one model call at our cost, the
 * number check, and the once-a-week claim. So it works once per reset; run
 * the reset again for a fresh one. Local test database only.
 */

import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { closeDatabase, createDatabase, getOrgBySlug } from '@haulq/db';
import { QUINN_SAMPLE_SLUG } from '@haulq/db/quinn-sample';
import type { Email, Mailer } from '../email/postmark.ts';
import { createQuinnModelClient } from '../quinn/client.ts';
import { sendDigest } from '../quinn/digest.ts';

async function main() {
  const url = process.env['DATABASE_URL'];
  if (!url) throw new Error('Set DATABASE_URL to the local test database first.');
  const { testDatabaseProblem } = await import('@haulq/db/test-database-guard');
  const problem = testDatabaseProblem(process.env);
  if (problem) throw new Error(problem);

  const out = resolve(process.argv[2] ?? '../../quinn-digest-preview.html');
  const db = createDatabase({ url, max: 2 });
  try {
    const org = await getOrgBySlug(db, QUINN_SAMPLE_SLUG);
    if (!org) throw new Error('No demo org. Run quinn:reset-demo first.');

    let first: Email | null = null;
    const mailer: Mailer = {
      name: 'file',
      async send(email) {
        first ??= email;
      },
    };
    const outcome = await sendDigest(
      {
        db,
        client: createQuinnModelClient(),
        mailer,
        webOrigin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
        log: { info: () => {}, warn: (o: unknown, m?: string) => console.warn(m, o), error: (o: unknown, m?: string) => console.error(m, o) },
      },
      { id: org.id, name: org.name },
    );
    if (!first) {
      console.log(`No email built (${outcome}).${outcome === 'already_done' ? ' Run quinn:reset-demo for a fresh week.' : ''}`);
      process.exitCode = 1;
      return;
    }
    const email: Email = first;
    await writeFile(out, email.html);
    console.log(`Digest ${outcome}. Subject: ${email.subject}\nSaved to ${out}`);
  } finally {
    await closeDatabase(db);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
