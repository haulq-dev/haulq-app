/**
 * Quinn's cost report, the balance the web panel reads, and who may rate an
 * answer. QUINN_BUILD_PLAN.md 1.5. Skips without DATABASE_URL.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  appendQuinnMessage,
  createQuinnConversation,
  createTestUser,
  destroyTestOrg,
  destroyTestUser,
  grantCredits,
  placeHold,
  recordEvent,
  releaseHold,
  setQuinnMessageCredits,
  setQuinnMessageFeedback,
  settleHold,
  testScope,
  type Scope,
} from '@haulq/db';
import type { FastifyInstance } from 'fastify';
import { loadEnv } from '../env.ts';
import { buildServer } from '../server.ts';

const url = process.env['DATABASE_URL'];
const suite = url ? describe : describe.skip;

const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;

let app: FastifyInstance;
let userId: string;
let orgId: string;
let s: Scope;
let answerId: string;
let questionRowId: string;
const orgs: string[] = [];

const headers = (org = orgId) => ({ 'x-haulq-org-id': org, 'x-haulq-user-id': userId });

async function createOrg(name: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/orgs',
    headers: { 'x-haulq-user-id': userId },
    payload: { name, contactEmail: 'owner@example.com' },
  });
  const id = res.json().org.id as string;
  orgs.push(id);
  return id;
}

function server(extra: Record<string, string>) {
  return buildServer(
    loadEnv({ ...process.env, NODE_ENV: 'test', DATABASE_URL: url!, QUINN_ENABLED: 'true', LOG_LEVEL: 'fatal', ...extra }),
    { quinnClient: { stream: () => assert.fail('no model call in these tests') } },
  );
}

const costs = (authorization?: string, query = '') =>
  app.inject({
    method: 'GET',
    url: `/v1/admin/quinn/costs${query}`,
    headers: authorization ? { authorization } : {},
  });

suite('quinn 1.5 routes', () => {
  before(async () => {
    app = await server({ QUINN_ADMIN_USER: 'admin', QUINN_ADMIN_PASSWORD: 'test-only' });
    userId = (await createTestUser(app.db)).id;
    orgId = await createOrg('Quinn Cost Carrier');
    s = testScope(app.db, orgId, { type: 'user', id: userId });

    await grantCredits(s, { source: 'plan', credits: 500, expiresAt: new Date(Date.now() + 10 * 86_400_000) });
    await grantCredits(s, { source: 'pack', credits: 1300 });

    const conv = await createQuinnConversation(s, { userId, entryPoint: 'chat' });
    const base = { conversationId: conv.id, questionId: '00000000-0000-4000-8000-000000000001' };
    questionRowId = (await appendQuinnMessage(s, { ...base, role: 'user', content: [] })).id;
    answerId = (
      await appendQuinnMessage(s, {
        ...base,
        role: 'assistant',
        content: [],
        model: 'claude-sonnet-5-5',
        inputTokens: 3000,
        outputTokens: 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costMicros: 11_000,
      })
    ).id;
    const { holdId } = await placeHold(s, { credits: 5, route: 'chat', dailyCap: 1000 });
    await settleHold(s, {
      holdId,
      credits: 2,
      messageId: answerId,
      model: 'claude-sonnet-5-5',
      route: 'chat',
      modelCalls: 1,
      costMicros: 11_000,
      stopReason: 'end_turn',
    });
    // A weekly digest HaulQ paid for (1.7): its cost shows separately from questions.
    await recordEvent({ db: app.db, ctx: { orgId, actor: { type: 'agent', model: 'claude-haiku-5-5' }, correlationId: crypto.randomUUID() } }, 'quinn.digest', {
      subjectId: orgId,
      payload: { week: '2026-W50', outcome: 'sent', emails: 1, model: 'claude-haiku-5-5', inputTokens: 2000, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0, costMicros: 350 },
    });
  });

  after(async () => {
    for (const id of orgs) await destroyTestOrg(app.db, id);
    await destroyTestUser(app.db, userId);
    await app.close();
  });

  it('reports spend by day, org and model, with credits sold and used', async () => {
    const res = await costs(basic('admin', 'test-only'), '?days=1');
    assert.equal(res.statusCode, 200);
    const body = res.json();

    const org = body.orgs.find((o: { orgId: string }) => o.orgId === orgId);
    assert.deepEqual(org, {
      orgId,
      orgName: 'Quinn Cost Carrier',
      creditsSold: 1300,
      planCreditsGranted: 500,
      adjustmentCredits: 0,
      creditsUsed: 2,
      aiCostUsd: 0.011,
      digests: 1,
      digestCostUsd: 0.00035,
    });
    const rows = body.spend.filter((r: { orgId: string }) => r.orgId === orgId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].day, new Date().toISOString().slice(0, 10));
    assert.equal(rows[0].model, 'claude-sonnet-5-5');
    assert.equal(rows[0].calls, 1);
    assert.equal(rows[0].inputTokens, 3000);
    assert.equal(rows[0].outputTokens, 500);
    assert.equal(rows[0].aiCostUsd, 0.011);
    assert.ok(body.totals.creditsUsed >= 2);
    assert.ok(body.totals.digests >= 1);
  });

  it('usage counts questions, lookups, ratings, stops and failures, and no question text', async () => {
    const org = await createOrg('Quinn Usage Carrier');
    const u = testScope(app.db, org, { type: 'user', id: userId });
    const conv = await createQuinnConversation(u, { userId, entryPoint: 'chat' });
    const q = { conversationId: conv.id, questionId: '00000000-0000-4000-8000-000000000002' };
    await appendQuinnMessage(u, { ...q, role: 'user', content: [{ type: 'text', text: 'SECRET QUESTION' }] });
    await appendQuinnMessage(u, {
      ...q,
      role: 'assistant',
      content: [{ type: 'tool_use', id: 't1', name: 'receivables_aging', input: {} }],
      model: 'claude-sonnet-5-5',
      stopReason: 'tool_use',
    });
    const final = await appendQuinnMessage(u, {
      ...q,
      role: 'assistant',
      content: [{ type: 'text', text: 'SECRET ANSWER' }],
      model: 'claude-sonnet-5-5',
      stopReason: 'end_turn',
    });
    await setQuinnMessageCredits(u, final.id, 3);
    await setQuinnMessageFeedback(u, final.id, 1);
    await grantCredits(u, { source: 'adjustment', credits: 50 });
    for (const reason of ['stopped', 'error', 'error']) {
      const { holdId } = await placeHold(u, { credits: 5, route: 'chat', dailyCap: 1000 });
      await releaseHold(u, holdId, reason);
    }

    const res = await app.inject({ method: 'GET', url: '/v1/admin/quinn/usage?days=1', headers: { authorization: basic('admin', 'test-only') } });
    assert.equal(res.statusCode, 200);
    assert.ok(!res.body.includes('SECRET'), 'no question or answer text in the report');
    const body = res.json();
    const row = body.byOrg.find((o: { orgId: string }) => o.orgId === org);
    assert.deepEqual(row, {
      orgId: org,
      orgName: 'Quinn Usage Carrier',
      questions: 1,
      activeUsers: 1,
      thumbsUp: 1,
      thumbsDown: 0,
      failed: 2,
      stopped: 1,
    });
    assert.ok(body.skills.some((k: { skill: string; calls: number }) => k.skill === 'receivables_aging' && k.calls >= 1));
    assert.equal(body.byDay[0].day, new Date().toISOString().slice(0, 10));
    assert.ok(body.outcomes.answered >= 1 && body.outcomes.failed >= 2 && body.outcomes.stopped >= 1);
    assert.ok(body.feedback.thumbsUp >= 1);

    assert.equal((await app.inject({ method: 'GET', url: '/v1/admin/quinn/usage' })).statusCode, 401);
  });

  it('refuses a missing or wrong password, and a tenant login', async () => {
    assert.equal((await costs()).statusCode, 401);
    assert.equal((await costs(basic('admin', 'wrong'))).statusCode, 401);
    const tenant = await app.inject({ method: 'GET', url: '/v1/admin/quinn/costs', headers: headers() });
    assert.equal(tenant.statusCode, 401);
  });

  it('is off until a login is configured', async () => {
    const bare = await server({ QUINN_ADMIN_USER: '', QUINN_ADMIN_PASSWORD: '' });
    try {
      const res = await bare.inject({ method: 'GET', url: '/v1/admin/quinn/costs', headers: { authorization: basic('', '') } });
      assert.equal(res.statusCode, 503);
    } finally {
      await bare.close();
    }
  });

  it('the balance carries the monthly plan amount and refresh date', async () => {
    const body = (await app.inject({ method: 'GET', url: '/v1/quinn/balance', headers: headers() })).json();
    assert.equal(body.planCredits, 500);
    assert.ok(Date.parse(body.refreshesAt) > Date.now());

    const fresh = await createOrg('Quinn New Carrier');
    const none = (await app.inject({ method: 'GET', url: '/v1/quinn/balance', headers: headers(fresh) })).json();
    assert.equal(none.planCredits, 500);
    assert.equal(none.refreshesAt, null);
    assert.equal(none.available, 0);
  });

  it('stores feedback on an answer, clears it, and refuses anything else', async () => {
    const rate = (id: string, feedback: unknown, org = orgId) =>
      app.inject({ method: 'POST', url: `/v1/quinn/messages/${id}/feedback`, headers: headers(org), payload: { feedback } });
    const stored = async () =>
      (await app.db.execute(`select feedback from quinn_messages where id = '${answerId}'`))[0]!['feedback'];

    assert.equal((await rate(answerId, 1)).statusCode, 204);
    assert.equal(await stored(), 1);
    assert.equal((await rate(answerId, null)).statusCode, 204);
    assert.equal(await stored(), null);

    assert.equal((await rate(answerId, 2)).statusCode, 400);
    assert.equal((await rate(questionRowId, 1)).statusCode, 404, 'a question is not an answer');
    const other = await createOrg('Quinn Other Carrier');
    assert.equal((await rate(answerId, 1, other)).statusCode, 404, "another org's answer");
    assert.equal(await stored(), null);
  });
});
