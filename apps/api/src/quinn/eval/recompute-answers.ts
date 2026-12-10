#!/usr/bin/env node
/**
 * Recompute the expected answers in `questions.json` from the seeded DB.
 *
 *   export DATABASE_URL=postgres://haulq:haulq@localhost:5434/haulq
 *   pnpm --filter @haulq/db seed:quinn-sample
 *   pnpm --filter @haulq/api quinn:answers           # check: exit 1 if the file has drifted
 *   pnpm --filter @haulq/api quinn:answers --write   # rewrite the file's answers
 *
 * Re-run `--write` after reseeding on a new day: answers about "last month"
 * or "days overdue" move with the calendar. Local databases only, like the
 * seed itself.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { closeDatabase, createDatabase } from '@haulq/db';
import { computeAll, type Expected } from './answers.ts';

export const QUESTIONS_PATH = new URL('./questions.json', import.meta.url);

export interface Question {
  id: string;
  category: 'money' | 'loads' | 'documents' | 'brokers' | 'insights';
  route: 'haiku' | 'sonnet' | 'opus';
  question: string;
  expected?: Expected;
}

export interface QuestionsFile {
  about: string;
  org: string;
  routingRule: string;
  computedAt: string | null;
  questions: Question[];
}

export async function readQuestions(): Promise<QuestionsFile> {
  return JSON.parse(await readFile(QUESTIONS_PATH, 'utf8')) as QuestionsFile;
}

/** Fields that change minute to minute, so a check right after a write still passes. */
const VOLATILE = new Set(['detentionMinutes']);

export function stable(value: unknown): string {
  return JSON.stringify(value, (k, v) => (VOLATILE.has(k) ? undefined : v));
}

/** Question ids whose stored `value` differs from the freshly computed one. */
export function drift(file: QuestionsFile, fresh: Record<string, Expected>): string[] {
  return file.questions.filter((q) => stable(q.expected?.value) !== stable(fresh[q.id]?.value)).map((q) => q.id);
}

async function main() {
  const url = process.env['DATABASE_URL'];
  if (!url) {
    console.error('Set DATABASE_URL to the local test database first.');
    process.exit(1);
  }
  const { testDatabaseProblem } = await import('@haulq/db/test-database-guard');
  const problem = testDatabaseProblem(process.env);
  if (problem) {
    console.error(problem);
    process.exit(1);
  }

  const write = process.argv.includes('--write');
  const db = createDatabase({ url, max: 2 });
  try {
    const file = await readQuestions();
    const fresh = await computeAll(db, file.questions.map((q) => q.id));

    if (write) {
      const next: QuestionsFile = {
        ...file,
        computedAt: new Date().toISOString(),
        questions: file.questions.map((q) => ({ ...q, expected: fresh[q.id]! })),
      };
      await writeFile(QUESTIONS_PATH, `${JSON.stringify(next, null, 2)}\n`);
      console.log(`Wrote ${next.questions.length} expected answers to questions.json`);
      return;
    }

    const changed = drift(file, fresh);
    if (changed.length) {
      for (const id of changed) {
        const q = file.questions.find((x) => x.id === id)!;
        console.log(`${id}: ${q.question}\n  file: ${q.expected?.answer ?? '(none)'}\n  now:  ${fresh[id]!.answer}`);
      }
      console.log(`\n${changed.length} answers drifted. Run with --write to update.`);
      process.exitCode = 1;
    } else {
      console.log(`All ${file.questions.length} answers match the database.`);
    }
  } finally {
    await closeDatabase(db);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
