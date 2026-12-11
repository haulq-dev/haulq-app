#!/usr/bin/env node
/**
 * Quinn cost test (QUINN_BUILD_PLAN.md 1.8). Runs the eval questions through the
 * real Claude models against the Sample Trucking Co. seed in the LOCAL test DB,
 * and reports cost, credits and cache use per route. This spends real money.
 *
 *   pnpm --filter @haulq/api quinn:cost-test -- --ids m01,m03,i05 --budget 0.25
 *   pnpm --filter @haulq/api quinn:cost-test -- --all --budget 1.00
 *
 * Safety:
 * - Refuses any database that isn't the local test DB.
 * - Hard budget (USD, default 0.50): stops before the next question once spend
 *   reaches it. A single question can still overshoot by its own cost.
 * - Needs ANTHROPIC_API_KEY in the environment. It never prints the key.
 *
 * Writes one JSON line per question to --out (default ./quinn-cost-test.jsonl)
 * with the answer text, the expected answer and the numbers, so a person can
 * grade them.
 */

import { appendFile, writeFile } from 'node:fs/promises';
import {
  closeDatabase,
  createDatabase,
  grantCredits,
  listQuinnMessages,
  testScope,
} from '@haulq/db';
import { seedQuinnSample, QUINN_SAMPLE_NAME } from '@haulq/db/quinn-sample';
import { computeAll } from '../quinn/eval/answers.ts';
import { readQuestions, type Question } from '../quinn/eval/recompute-answers.ts';
import { createQuinnModelClient } from '../quinn/client.ts';
import { askQuinn } from '../quinn/loop.ts';
import type { EntryPoint } from '../quinn/router.ts';

const ENTRY: Record<Question['route'], EntryPoint> = {
  haiku: 'lookup',
  sonnet: 'chat',
  opus: 'month_end_review',
};

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

interface Row {
  id: string;
  route: Question['route'];
  question: string;
  expected: string;
  answer: string;
  stopReason: string;
  credits: number;
  modelCalls: number;
  models: string[];
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  tools: string[];
  followups: string[];
  ms: number;
}

async function main() {
  const url = process.env['DATABASE_URL'];
  if (!url) throw new Error('Set DATABASE_URL to the local test database first.');
  const { testDatabaseProblem } = await import('@haulq/db/test-database-guard');
  const problem = testDatabaseProblem(process.env);
  if (problem) throw new Error(problem);
  if (!process.env['ANTHROPIC_API_KEY']) throw new Error('ANTHROPIC_API_KEY is not set.');

  const budgetUsd = Number(arg('budget') ?? '0.50');
  const out = arg('out') ?? 'quinn-cost-test.jsonl';
  const file = await readQuestions();
  const ids = process.argv.includes('--all') ? null : new Set((arg('ids') ?? '').split(',').filter(Boolean));
  const questions = file.questions.filter((q) => !ids || ids.has(q.id));
  if (questions.length === 0) throw new Error('No questions selected. Pass --ids a,b,c or --all.');

  const db = createDatabase({ url, max: 4 });
  try {
    const seed = await seedQuinnSample(db);
    const expected = await computeAll(db, questions.map((q) => q.id));
    const s = testScope(db, seed.orgId, { type: 'user', id: seed.ownerUserId });
    await grantCredits(s, { source: 'adjustment', credits: 100_000, note: 'cost test' });
    const client = createQuinnModelClient();

    await writeFile(out, '');
    let spentUsd = 0;
    const rows: Row[] = [];
    for (const q of questions) {
      if (spentUsd >= budgetUsd) {
        console.log(`Budget of $${budgetUsd.toFixed(2)} reached; stopping before ${q.id}.`);
        break;
      }
      let answer = '';
      const tools: string[] = [];
      let followups: string[] = [];
      const started = Date.now();
      const result = await askQuinn(
        {
          scope: s,
          role: 'owner',
          plan: 'fleet',
          userId: seed.ownerUserId,
          userLabel: 'Owner',
          orgName: QUINN_SAMPLE_NAME,
          entryPoint: ENTRY[q.route],
          question: q.question,
        },
        { client, dailyCap: 100_000, log: { warn: (o, m) => console.warn(m, o), error: (o, m) => console.error(m, o) } },
        (event) => {
          if (event.type === 'text') answer += event.delta;
          else if (event.type === 'tool_status' && event.state === 'running') tools.push(event.tool);
          else if (event.type === 'followups') followups = event.suggestions;
        },
      );
      if (!result.ok) {
        console.log(`${q.id}: failed (${result.code}). Stopping.`);
        break;
      }
      const msgs = (await listQuinnMessages(s, result.conversationId)).filter((m) => m.role === 'assistant' && m.model);
      const sum = (pick: (m: (typeof msgs)[number]) => number | null) => msgs.reduce((n, m) => n + (pick(m) ?? 0), 0);
      const row: Row = {
        id: q.id,
        route: q.route,
        question: q.question,
        expected: expected[q.id]?.answer ?? '',
        answer: answer.trim(),
        stopReason: result.stopReason,
        credits: result.credits,
        modelCalls: msgs.length,
        models: [...new Set(msgs.map((m) => m.model!))],
        inputTokens: sum((m) => m.inputTokens),
        outputTokens: sum((m) => m.outputTokens),
        cacheReadTokens: sum((m) => m.cacheReadTokens),
        cacheWriteTokens: sum((m) => m.cacheWriteTokens),
        costUsd: sum((m) => m.costMicros) / 1_000_000,
        tools,
        followups,
        ms: Date.now() - started,
      };
      spentUsd += row.costUsd;
      rows.push(row);
      await appendFile(out, `${JSON.stringify(row)}\n`);
      console.log(
        `${q.id} ${q.route.padEnd(6)} ${String(row.credits).padStart(3)} cr  $${row.costUsd.toFixed(4)}  ` +
          `calls ${row.modelCalls}  cacheRead ${row.cacheReadTokens}  ${row.stopReason}  (total $${spentUsd.toFixed(3)})`,
      );
    }

    console.log('\nPer route:');
    for (const route of ['haiku', 'sonnet', 'opus'] as const) {
      const r = rows.filter((x) => x.route === route);
      if (!r.length) continue;
      const avg = (pick: (x: Row) => number) => r.reduce((n, x) => n + pick(x), 0) / r.length;
      const max = Math.max(...r.map((x) => x.credits));
      console.log(
        `  ${route.padEnd(6)} n=${r.length}  avg ${avg((x) => x.credits).toFixed(1)} cr (max ${max})  ` +
          `avg $${avg((x) => x.costUsd).toFixed(4)}  avg calls ${avg((x) => x.modelCalls).toFixed(1)}  ` +
          `cache reads on ${r.filter((x) => x.cacheReadTokens > 0).length}/${r.length}`,
      );
    }
    console.log(`\nTotal spent: $${spentUsd.toFixed(3)} on ${rows.length} questions. Answers in ${out}.`);
  } finally {
    await closeDatabase(db);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
