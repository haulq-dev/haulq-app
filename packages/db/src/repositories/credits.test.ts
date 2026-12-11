/**
 * Quinn credits against a real database. QUINN_BUILD_PLAN.md 1.3.
 *
 * The invariant checked after every write: each lot's `remaining` equals the
 * sum of its ledger rows (`auditCreditLots` returns nothing). The headline
 * case is two questions at once on 10 credits: only one gets through.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import { closeDatabase, createDatabase, type Database } from '../client.ts';
import type { Scope } from '../context.ts';
import { readTimeline } from '../events/record.ts';
import {
  backdateCreditHoldForTest,
  createTestOrg,
  createTestUser,
  creditHoldForTest,
  creditLedgerForTest,
  destroyTestOrg,
  destroyTestUser,
  testScope,
  tryUpdateCreditLedgerForTest,
} from '../testing.ts';
import {
  auditCreditLots,
  CreditError,
  creditBalance,
  grantCredits,
  placeHold,
  releaseHold,
  settleHold,
  sweepStaleHolds,
} from './credits.ts';
import { appendQuinnMessage, createQuinnConversation } from './quinn.ts';

const url = process.env['DATABASE_URL'];
const suite = url ? describe : describe.skip;

let db: Database;
let userId: string;
const orgs: string[] = [];

async function freshOrg(): Promise<Scope> {
  const org = await createTestOrg(db, 'Credits Test Carrier');
  orgs.push(org.id);
  return testScope(db, org.id, { type: 'user', id: userId });
}

/** A stored assistant message to charge against. */
async function anAnswer(s: Scope): Promise<string> {
  const conv = await createQuinnConversation(s, { userId, entryPoint: 'chat' });
  const { id } = await appendQuinnMessage(s, {
    conversationId: conv.id,
    questionId: randomUUID(),
    role: 'assistant',
    content: [{ type: 'text', text: 'Three loads this week.' }],
    model: 'claude-haiku-5-5',
  });
  return id;
}

async function charge(s: Scope, holdId: string, credits: number) {
  return settleHold(s, {
    holdId,
    credits,
    messageId: await anAnswer(s),
    model: 'claude-haiku-5-5',
    route: 'lookup',
    modelCalls: 2,
    costMicros: credits * 10_000,
    stopReason: 'end_turn',
    onBehalfOfUserId: userId,
  });
}

const DAILY = 1000;

suite('quinn credits', () => {
  before(async () => {
    db = createDatabase({ url: url! });
    userId = (await createTestUser(db)).id;
  });

  after(async () => {
    for (const id of orgs) await destroyTestOrg(db, id);
    await destroyTestUser(db, userId);
    await closeDatabase(db);
  });

  let s: Scope;
  beforeEach(async () => {
    s = await freshOrg();
  });

  it('grants a lot with a matching ledger row', async () => {
    await grantCredits(s, { source: 'pack', credits: 500, expiresAt: new Date(Date.now() + 86_400_000) });
    const balance = await creditBalance(s);
    assert.equal(balance.spendable, 500);
    assert.equal(balance.available, 500);
    assert.ok(balance.nextExpiresAt);
    assert.deepEqual(await auditCreditLots(s), []);
  });

  it('refuses a hold the balance cannot cover, and the daily cap', async () => {
    await assert.rejects(placeHold(s, { credits: 5, route: 'lookup', dailyCap: DAILY }), (e: unknown) => {
      assert.ok(e instanceof CreditError);
      assert.equal(e.code, 'insufficient_credits');
      return true;
    });

    await grantCredits(s, { source: 'adjustment', credits: 100 });
    await assert.rejects(placeHold(s, { credits: 25, route: 'chat', dailyCap: 20 }), (e: unknown) => {
      assert.ok(e instanceof CreditError);
      assert.equal(e.code, 'daily_limit');
      return true;
    });
  });

  it('counts active holds against what a new question can use', async () => {
    await grantCredits(s, { source: 'pack', credits: 30 });
    await placeHold(s, { credits: 25, route: 'chat', dailyCap: DAILY });
    assert.equal((await creditBalance(s)).available, 5);
    await assert.rejects(placeHold(s, { credits: 25, route: 'chat', dailyCap: DAILY }), CreditError);
  });

  it('two questions at once on 10 credits: one holds, one is refused, and the books balance', async () => {
    await grantCredits(s, { source: 'pack', credits: 10 });

    // Each question needs 6 free to start. Run both at once: the lot lock
    // makes the second see the first's hold.
    const ask = async () => {
      const { holdId } = await placeHold(s, { credits: 6, route: 'chat', dailyCap: DAILY });
      return charge(s, holdId, 6);
    };
    const results = await Promise.allSettled([ask(), ask()]);

    const ok = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');
    assert.equal(ok.length, 1);
    assert.equal(refused.length, 1);
    const reason = (refused[0] as PromiseRejectedResult).reason;
    assert.ok(reason instanceof CreditError && reason.code === 'insufficient_credits');

    const balance = await creditBalance(s);
    assert.equal(balance.spendable, 4);
    assert.equal(balance.held, 0);
    assert.deepEqual(await auditCreditLots(s), []);
  });

  it('spends plan lots first, then packs by earliest expiry', async () => {
    const day = 86_400_000;
    const late = await grantCredits(s, { source: 'pack', credits: 10, expiresAt: new Date(Date.now() + 300 * day) });
    const soon = await grantCredits(s, { source: 'pack', credits: 10, expiresAt: new Date(Date.now() + 30 * day) });
    const plan = await grantCredits(s, { source: 'plan', credits: 5, expiresAt: new Date(Date.now() + 20 * day) });

    const { holdId } = await placeHold(s, { credits: 25, route: 'chat', dailyCap: DAILY });
    const result = await charge(s, holdId, 12);
    assert.deepEqual(result, { charged: 12, shortfall: 0 });

    const usage = (await creditLedgerForTest(db, s.ctx.orgId)).filter((r) => r.kind === 'usage');
    assert.deepEqual(
      usage.map((r) => [r.lotId, r.amount]),
      [
        [plan.lotId, -5],
        [soon.lotId, -7],
      ],
    );
    assert.ok(!usage.some((r) => r.lotId === late.lotId));
    assert.deepEqual(await auditCreditLots(s), []);
  });

  it('ignores expired lots', async () => {
    await grantCredits(s, { source: 'pack', credits: 50, expiresAt: new Date(Date.now() - 1000) });
    assert.equal((await creditBalance(s)).spendable, 0);
    await assert.rejects(placeHold(s, { credits: 5, route: 'lookup', dailyCap: DAILY }), CreditError);
  });

  it('records a shortfall instead of overdrawing a lot', async () => {
    await grantCredits(s, { source: 'pack', credits: 5 });
    const { holdId } = await placeHold(s, { credits: 5, route: 'lookup', dailyCap: DAILY });
    const result = await charge(s, holdId, 8);
    assert.deepEqual(result, { charged: 5, shortfall: 3 });
    assert.equal((await creditBalance(s)).spendable, 0);
    assert.deepEqual(await auditCreditLots(s), []);
  });

  it('charges a hold once, and a release charges nothing', async () => {
    await grantCredits(s, { source: 'pack', credits: 50 });
    const first = await placeHold(s, { credits: 5, route: 'lookup', dailyCap: DAILY });
    await charge(s, first.holdId, 2);
    await assert.rejects(charge(s, first.holdId, 2), (e: unknown) => {
      assert.ok(e instanceof CreditError && e.code === 'hold_already_settled');
      return true;
    });

    const second = await placeHold(s, { credits: 5, route: 'lookup', dailyCap: DAILY });
    await releaseHold(s, second.holdId, 'api_error');
    const balance = await creditBalance(s);
    assert.equal(balance.spendable, 48);
    assert.equal(balance.held, 0);
    assert.equal(balance.usedToday, 2);
  });

  it('writes the charge to the event log as the agent, on behalf of the user', async () => {
    await grantCredits(s, { source: 'pack', credits: 50 });
    const { holdId } = await placeHold(s, { credits: 5, route: 'lookup', dailyCap: DAILY });
    await charge(s, holdId, 3);
    const [event] = (await readTimeline(s)).filter((e) => e.verb === 'quinn.charged');
    assert.ok(event);
    assert.equal(event.actorType, 'agent');
    assert.equal(event.actorId, 'claude-haiku-5-5');
    assert.match(event.explanation, /Charged 3 Quinn credits/);
  });

  it('sweeps holds older than 10 minutes and leaves fresh ones', async () => {
    await grantCredits(s, { source: 'pack', credits: 50 });
    const stale = await placeHold(s, { credits: 5, route: 'lookup', dailyCap: DAILY });
    const fresh = await placeHold(s, { credits: 5, route: 'lookup', dailyCap: DAILY });
    await backdateCreditHoldForTest(db, stale.holdId, 11);

    assert.ok((await sweepStaleHolds(db, 10)) >= 1);
    assert.equal((await creditHoldForTest(db, stale.holdId))?.status, 'released');
    assert.equal((await creditHoldForTest(db, stale.holdId))?.releasedReason, 'stale');
    assert.equal((await creditHoldForTest(db, fresh.holdId))?.status, 'active');
  });

  it('keeps one org out of another org\'s credits', async () => {
    await grantCredits(s, { source: 'pack', credits: 50 });
    const other = await freshOrg();
    assert.equal((await creditBalance(other)).spendable, 0);
    const { holdId } = await placeHold(s, { credits: 5, route: 'lookup', dailyCap: DAILY });
    await assert.rejects(charge(other, holdId, 1), (e: unknown) => e instanceof CreditError && e.code === 'hold_not_found');
  });

  it('refuses edits to the ledger', async () => {
    await grantCredits(s, { source: 'pack', credits: 5 });
    await assert.rejects(tryUpdateCreditLedgerForTest(db, s.ctx.orgId), /append-only/);
  });
});
