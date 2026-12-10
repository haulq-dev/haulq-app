/**
 * The Quinn eval set (QUINN_BUILD_PLAN.md Phase 0 item 2).
 *
 * The file checks need no database. The database check seeds the sample org
 * and makes sure every question's answer can be computed from it. It does not
 * compare against the file's stored answers: those move with the calendar
 * ("last month", "days overdue"), and `recompute-answers.ts` is the tool for
 * that, not a test that starts failing at midnight.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { closeDatabase, createDatabase, type Database } from '@haulq/db';
import { removeQuinnSample, seedQuinnSample } from '@haulq/db/quinn-sample';
import { ANSWERS, computeAll, type Expected } from './answers.ts';
import { readQuestions, type QuestionsFile } from './recompute-answers.ts';

describe('questions.json', () => {
  let file: QuestionsFile;
  before(async () => {
    file = await readQuestions();
  });

  it('has 50 questions with unique ids', () => {
    assert.equal(file.questions.length, 50);
    assert.equal(new Set(file.questions.map((q) => q.id)).size, 50);
  });

  it('routes every question to a model tier the plan allows', () => {
    for (const q of file.questions) assert.ok(['haiku', 'sonnet', 'opus'].includes(q.route), `${q.id}: ${q.route}`);
    for (const route of ['haiku', 'sonnet', 'opus']) {
      assert.ok(file.questions.some((q) => q.route === route), `no ${route} questions`);
    }
  });

  it('covers money, loads, documents, brokers and insights', () => {
    for (const c of ['money', 'loads', 'documents', 'brokers', 'insights']) {
      assert.ok(file.questions.filter((q) => q.category === c).length >= 5, c);
    }
  });

  it('has an expected answer for every question, and code that computes it', () => {
    for (const q of file.questions) {
      assert.ok(q.expected?.answer, `${q.id} has no expected answer`);
      assert.ok(ANSWERS[q.id], `${q.id} has no answer function`);
    }
    assert.equal(Object.keys(ANSWERS).length, file.questions.length, 'no orphan answer functions');
  });
});

const url = process.env['DATABASE_URL'];
const suite = url ? describe : describe.skip;

suite('answers against the seeded sample org', () => {
  let db: Database;
  let fresh: Record<string, Expected>;

  before(async () => {
    db = createDatabase({ url: url!, max: 2 });
    await seedQuinnSample(db);
    const file = await readQuestions();
    fresh = await computeAll(db, file.questions.map((q) => q.id));
  });

  after(async () => {
    await removeQuinnSample(db);
    await closeDatabase(db);
  });

  it('computes a non-empty answer for all 50 questions', () => {
    assert.equal(Object.keys(fresh).length, 50);
    for (const [id, e] of Object.entries(fresh)) {
      assert.ok(e.answer.length > 0, id);
      assert.ok(!/undefined|NaN/.test(e.answer), `${id}: ${e.answer}`);
    }
  });
});
