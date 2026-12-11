/**
 * Nudges against a real database. QUINN_BUILD_PLAN.md 1.6.
 *
 * Org A is the Phase 0 sample carrier, built so every rule fires. Org B is
 * empty. Seeds the sample org (about 20 s) and removes it afterwards, so
 * reseed if you want it. Skips without DATABASE_URL.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  addTestMembership,
  createTestOrg,
  createTestUser,
  creditBalance,
  destroyTestOrg,
  destroyTestUser,
  hideNudge,
  listHiddenNudgeIds,
  testScope,
  type Scope,
} from '@haulq/db';
import {
  AUTHORITY_CHANGE_BROKER,
  removeQuinnSample,
  seedQuinnSample,
  SLOW_BROKER,
  type QuinnSampleResult,
} from '@haulq/db/quinn-sample';
import type { FastifyInstance } from 'fastify';
import { loadEnv } from '../env.ts';
import { buildServer } from '../server.ts';
import { allNudges, MAX_NUDGES, nudgesFor, rankNudges, type Nudge, type NudgeType } from './nudges.ts';

const url = process.env['DATABASE_URL'];
const suite = url ? describe : describe.skip;

let app: FastifyInstance;
let sample: QuinnSampleResult;
let a: Scope;
let b: Scope;
let bOrgId: string;
const users: string[] = [];
let userId: string;
let otherUserId: string;

const ofType = (nudges: Nudge[], type: NudgeType) => nudges.filter((n) => n.type === type);
const headers = (orgId: string, user = userId) => ({ 'x-haulq-org-id': orgId, 'x-haulq-user-id': user });

async function get(orgId: string, user = userId) {
  const res = await app.inject({ method: 'GET', url: '/v1/quinn/nudges', headers: headers(orgId, user) });
  assert.equal(res.statusCode, 200, res.body);
  return (res.json() as { items: Nudge[] }).items;
}

async function member(orgId: string, role: 'owner' | 'dispatcher' | 'driver') {
  const id = (await createTestUser(app.db)).id;
  users.push(id);
  await addTestMembership(app.db, { orgId, userId: id, role });
  return id;
}

suite('quinn nudges', () => {
  before(async () => {
    app = await buildServer(
      loadEnv({ ...process.env, NODE_ENV: 'test', DATABASE_URL: url!, QUINN_ENABLED: 'true', LOG_LEVEL: 'fatal' }),
      { quinnClient: { stream: () => assert.fail('nudges must never call the model') } as never },
    );
    sample = await seedQuinnSample(app.db);
    userId = await member(sample.orgId, 'owner');
    otherUserId = await member(sample.orgId, 'dispatcher');
    bOrgId = (await createTestOrg(app.db)).id;
    await addTestMembership(app.db, { orgId: bOrgId, userId });
    a = testScope(app.db, sample.orgId, { type: 'user', id: userId });
    b = testScope(app.db, bOrgId, { type: 'user', id: userId });
  });

  after(async () => {
    await removeQuinnSample(app.db);
    await destroyTestOrg(app.db, bOrgId);
    for (const id of users) await destroyTestUser(app.db, id);
    await app.close();
  });

  it('every rule fires on the sample carrier', async () => {
    const all = await allNudges(a);
    for (const n of all) console.log(`  ${n.type.padEnd(12)} $${n.dollarsAtStake ?? '-'}  [${n.action.label}]  ${n.title}`);

    assert.equal(ofType(all, 'uninvoiced').length, 2);
    for (const ref of sample.refs.deliveredNotInvoiced) {
      assert.ok(ofType(all, 'uninvoiced').some((n) => n.title.includes(`Load ${ref} `)), `uninvoiced ${ref}`);
    }
    assert.match(ofType(all, 'overdue')[0]!.title, /^4 invoices are past due, \$2,025\.00 still owed\.$/);
    assert.equal(ofType(all, 'missing_pod').length, 1);
    assert.match(ofType(all, 'missing_pod')[0]!.title, new RegExp(`Load ${sample.refs.missingPod} `));
    assert.equal(ofType(all, 'slow_broker').length, 1);
    assert.ok(ofType(all, 'slow_broker')[0]!.title.startsWith(SLOW_BROKER));
    const [authority] = ofType(all, 'authority');
    assert.ok(authority!.title.startsWith(AUTHORITY_CHANGE_BROKER));
    assert.ok(authority!.title.includes(sample.refs.authorityChangeOpenLoads.join(', ')));
    assert.equal(ofType(all, 'detention').length, 1);
    assert.match(ofType(all, 'detention')[0]!.title, new RegExp(`Load ${sample.refs.detention} `));

    // Ids hold still from one call to the next.
    assert.deepEqual((await allNudges(a)).map((n) => n.id), all.map((n) => n.id));
  });

  it('ranks by dollars at stake, with unknown amounts last, and shows three', async () => {
    const n = (id: string, dollarsAtStake: number | null) => ({ id, dollarsAtStake }) as Nudge;
    assert.deepEqual(
      rankNudges([n('d', null), n('c', 5), n('b', 900), n('a', 5)]).map((x) => x.id),
      ['b', 'a', 'c', 'd'],
    );
    const all = await allNudges(a);
    assert.deepEqual(await nudgesFor(a, userId), all.slice(0, MAX_NUDGES));
  });

  it('keeps carriers apart', async () => {
    assert.deepEqual(await allNudges(b), []);
    assert.deepEqual(await get(bOrgId), []);
    // Hiding an id from another carrier's account hides nothing in this one.
    const [top] = await nudgesFor(a, userId);
    await hideNudge(b, { userId, nudgeId: top!.id, snoozeDays: null });
    assert.equal((await nudgesFor(a, userId))[0]!.id, top!.id);
  });

  it('dismiss and snooze last, per person, and the next nudge moves up', async () => {
    assert.equal((await creditBalance(a)).available, 0, 'nudges show with no credits');
    const [first, second, third] = await get(sample.orgId);

    for (const [id, verb] of [[first!.id, 'dismiss'], [second!.id, 'snooze']] as const) {
      const res = await app.inject({ method: 'POST', url: `/v1/quinn/nudges/${id}/${verb}`, headers: headers(sample.orgId) });
      assert.equal(res.statusCode, 204, res.body);
    }

    const left = await get(sample.orgId);
    assert.equal(left.length, MAX_NUDGES);
    assert.equal(left[0]!.id, third!.id);
    assert.ok(!left.some((n) => n.id === first!.id || n.id === second!.id));
    assert.equal((await get(sample.orgId, otherUserId))[0]!.id, first!.id, 'a colleague still sees it');
  });

  it('wakes a snoozed nudge once its time passes', async () => {
    await hideNudge(a, { userId: otherUserId, nudgeId: 'overdue:x', snoozeDays: 3 });
    assert.ok((await listHiddenNudgeIds(a, otherUserId)).has('overdue:x'));
    await hideNudge(a, { userId: otherUserId, nudgeId: 'overdue:x', snoozeDays: -1 });
    assert.ok(!(await listHiddenNudgeIds(a, otherUserId)).has('overdue:x'));
  });

  it('refuses a made-up id and a driver', async () => {
    const bad = await app.inject({ method: 'POST', url: '/v1/quinn/nudges/nonsense/dismiss', headers: headers(sample.orgId) });
    assert.equal(bad.statusCode, 400);
    const driver = await member(sample.orgId, 'driver');
    const res = await app.inject({ method: 'GET', url: '/v1/quinn/nudges', headers: headers(sample.orgId, driver) });
    assert.equal(res.statusCode, 403);
  });
});
