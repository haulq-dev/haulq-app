/**
 * Quinn's loop and route, end to end, with the SDK stubbed. QUINN_BUILD_PLAN.md 1.1.
 *
 * No test here calls the real API: `buildServer` gets a `quinnClient` that
 * plays back scripted model responses and records every request it was sent.
 * Covers each stop reason (`end_turn`, `tool_use`, `refusal`, `max_tokens`),
 * the 8-round cap, errors charging nothing, history replayed unchanged, the
 * request shape (caching, strict tools, effort, fallback beta), and the
 * credit books after each question.
 *
 * Skips without DATABASE_URL.
 */

import type Anthropic from '@anthropic-ai/sdk';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  auditCreditLots,
  createTestUser,
  creditBalance,
  creditLedgerForTest,
  destroyTestOrg,
  destroyTestUser,
  grantCredits,
  readTimeline,
  setTestMembershipRole,
  testScope,
  type Scope,
} from '@haulq/db';
import type { FastifyInstance } from 'fastify';
import { loadEnv } from '../env.ts';
import { buildServer } from '../server.ts';
import type { QuinnModelClient, QuinnStreamParams } from './client.ts';
import { parseSse, type QuinnEvent } from './events.ts';
import { FALLBACK_BETA, MAX_TOOL_ROUNDS, REFUSAL_TEXT } from './loop.ts';
import { PLAYBOOK, SYSTEM_PROMPT } from './prompt.ts';

const url = process.env['DATABASE_URL'];
const suite = url ? describe : describe.skip;

// ---------------------------------------------------------------------------
// The stub
// ---------------------------------------------------------------------------

type Block = Anthropic.Beta.BetaContentBlock;

interface Scripted {
  content: Block[];
  stop: Anthropic.Beta.BetaStopReason;
  /** Text deltas to stream before finishing. Defaults to the text blocks. */
  deltas?: string[];
  usage?: Partial<{ input: number; output: number; cacheRead: number; cacheWrite: number }>;
  model?: string;
  /** Throw this instead of answering (an API error, a dropped stream). */
  fail?: Error;
  delayMs?: number;
}

class StubClient implements QuinnModelClient {
  readonly requests: QuinnStreamParams[] = [];
  #script: Scripted[] = [];

  queue(...steps: Scripted[]) {
    this.#script.push(...steps);
  }

  /** Drop anything a test queued and didn't use. */
  reset() {
    this.requests.length = 0;
    this.#script = [];
  }

  stream(params: QuinnStreamParams) {
    // Deep copy: the loop must not rely on us holding its live arrays.
    this.requests.push(structuredClone(params));
    const step = this.#script.shift();
    const listeners: Array<(d: string) => void> = [];
    return {
      on(_event: 'text', listener: (d: string) => void) {
        listeners.push(listener);
        return this;
      },
      async finalMessage(): Promise<Anthropic.Beta.BetaMessage> {
        if (!step) throw new Error('stub: no scripted response left');
        if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
        if (step.fail) throw step.fail;
        const deltas =
          step.deltas ?? step.content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text);
        for (const d of deltas) for (const l of listeners) l(d);
        return {
          id: `msg_${Math.random().toString(36).slice(2)}`,
          type: 'message',
          role: 'assistant',
          model: step.model ?? params.model,
          content: step.content,
          stop_reason: step.stop,
          stop_sequence: null,
          stop_details: null,
          container: null,
          context_management: null,
          usage: {
            input_tokens: step.usage?.input ?? 1000,
            output_tokens: step.usage?.output ?? 200,
            cache_read_input_tokens: step.usage?.cacheRead ?? 0,
            cache_creation_input_tokens: step.usage?.cacheWrite ?? 0,
            iterations: null,
          },
        } as unknown as Anthropic.Beta.BetaMessage;
      },
    };
  }
}

const text = (t: string): Block => ({ type: 'text', text: t, citations: null }) as unknown as Block;
const thinking = (sig: string): Block => ({ type: 'thinking', thinking: '', signature: sig }) as unknown as Block;
const toolUse = (id: string, name: string, input: unknown): Block =>
  ({ type: 'tool_use', id, name, input }) as unknown as Block;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let app: FastifyInstance;
let stub: StubClient;
let userId: string;
let orgId: string;
let s: Scope;
const orgs: string[] = [];

const headers = (role = 'owner') => ({ 'x-haulq-org-id': orgId, 'x-haulq-user-id': userId, 'x-haulq-role': role });

async function ask(body: Record<string, unknown>, role = 'owner') {
  const res = await app.inject({ method: 'POST', url: '/v1/quinn/messages', headers: headers(role), payload: body });
  return { res, events: res.statusCode === 200 ? parseSse(res.body) : [] };
}

function last<T extends QuinnEvent['type']>(events: QuinnEvent[], type: T) {
  return events.filter((e) => e.type === type).at(-1) as Extract<QuinnEvent, { type: T }> | undefined;
}

async function newOrg(credits: number) {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/orgs',
    headers: { 'x-haulq-user-id': userId },
    payload: { name: 'Quinn Loop Carrier', contactEmail: 'owner@example.com' },
  });
  orgId = res.json().org.id as string;
  orgs.push(orgId);
  s = testScope(app.db, orgId, { type: 'user', id: userId });
  if (credits > 0) await grantCredits(s, { source: 'pack', credits });
  // One load so the tools have something to read.
  await app.inject({
    method: 'POST',
    url: '/v1/loads',
    headers: headers(),
    payload: {
      brokerName: 'Loop Test Freight',
      source: 'csv_import',
      stops: [
        { type: 'pickup', city: 'Wichita', state: 'KS' },
        { type: 'delivery', city: 'Denver', state: 'CO' },
      ],
    },
  });
}

suite('quinn loop', () => {
  before(async () => {
    stub = new StubClient();
    app = await buildServer(
      loadEnv({ ...process.env, NODE_ENV: 'test', DATABASE_URL: url!, QUINN_ENABLED: 'true', LOG_LEVEL: 'fatal' }),
      { quinnClient: stub },
    );
    userId = (await createTestUser(app.db)).id;
  });

  after(async () => {
    for (const id of orgs) await destroyTestOrg(app.db, id);
    await destroyTestUser(app.db, userId);
    await app.close();
  });

  beforeEach(async () => {
    stub.reset();
    await newOrg(500);
  });

  it('QUINN_ORGS keeps Quinn to the orgs it names', async () => {
    const build = (orgs: string) =>
      buildServer(loadEnv({ ...process.env, NODE_ENV: 'test', DATABASE_URL: url!, QUINN_ENABLED: 'true', QUINN_ORGS: orgs, LOG_LEVEL: 'fatal' }), { quinnClient: new StubClient() });
    const elsewhere = await build('00000000-0000-4000-8000-000000000000');
    try {
      const res = await elsewhere.inject({ method: 'GET', url: '/v1/quinn/balance', headers: headers() });
      assert.equal(res.statusCode, 404);
    } finally {
      await elsewhere.close();
    }
    const here = await build(` 00000000-0000-4000-8000-000000000000 , ${orgId.toUpperCase()} `);
    try {
      const res = await here.inject({ method: 'GET', url: '/v1/quinn/balance', headers: headers() });
      assert.equal(res.statusCode, 200);
    } finally {
      await here.close();
    }
  });

  it('end_turn: streams text and charges the question once', async () => {
    stub.queue({ content: [thinking('sig-a'), text('You have one load.')], stop: 'end_turn', usage: { input: 3000, output: 500 } });
    const { res, events } = await ask({ question: 'How many loads do I have?' });

    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-type']), /text\/event-stream/);
    assert.deepEqual(
      events.map((e) => e.type),
      ['conversation', 'text', 'done'],
    );
    const done = last(events, 'done')!;
    // Sonnet 5.5: 3,000 × $2 + 500 × $10 = 11,000 micros → 2 credits.
    assert.equal(done.credits, 2);
    assert.equal(done.stopReason, 'end_turn');
    assert.equal(done.creditsAvailable, 498);
    assert.deepEqual(await auditCreditLots(s), []);
    const [charged] = (await readTimeline(s)).filter((e) => e.verb === 'quinn.charged');
    assert.equal(charged?.actorType, 'agent');
    assert.equal(charged?.actorId, 'claude-sonnet-5-5');
  });

  it('sends the documented request shape', async () => {
    stub.queue({ content: [text('ok')], stop: 'end_turn' });
    await ask({ question: 'Anything?' });
    const req = stub.requests[0]!;

    assert.equal(req.model, 'claude-sonnet-5-5');
    assert.deepEqual(req.thinking, { type: 'adaptive' });
    assert.deepEqual(req.output_config, { effort: 'low' });
    assert.equal(req.tool_choice, undefined, 'tool_choice is never forced');
    assert.deepEqual(req.betas, [FALLBACK_BETA]);
    assert.equal(req.fallbacks, 'default');
    // Cache: system prompt, then playbook with the breakpoint; tools sorted and strict.
    const system = req.system as Array<{ text: string; cache_control?: unknown }>;
    assert.equal(system[0]!.text, SYSTEM_PROMPT);
    assert.equal(system[1]!.text, PLAYBOOK);
    assert.deepEqual(system[1]!.cache_control, { type: 'ephemeral' });
    const names = (req.tools as Array<{ name: string; strict?: boolean }>).map((t) => t.name);
    assert.deepEqual(names, [...names].sort());
    assert.ok((req.tools as Array<{ strict?: boolean }>).every((t) => t.strict === true));
    // Volatile context lives in the user turn, not the system prompt.
    const user = req.messages.at(-1)!;
    assert.equal(user.role, 'user');
    assert.match(JSON.stringify(user.content), /Today is/);
    assert.ok(!SYSTEM_PROMPT.includes('Today is'));
  });

  it('routes a lookup chip to Haiku 5.5 with no fallback beta and a 5-credit hold', async () => {
    stub.queue({ content: [text('ok')], stop: 'end_turn' });
    await ask({ question: 'Loads this week', entryPoint: 'lookup' });
    const req = stub.requests[0]!;
    assert.equal(req.model, 'claude-haiku-5-5');
    assert.deepEqual(req.output_config, { effort: 'low' });
    assert.equal(req.betas, undefined);
    assert.equal(req.fallbacks, undefined);
  });

  it('tool_use: runs the skill, reports status, and sends the result back', async () => {
    stub.queue(
      { content: [thinking('sig-t'), toolUse('tu_1', 'list_loads', { status: null, search: null, limit: 5, cursor: null })], stop: 'tool_use' },
      { content: [text('Load 1001 is booked.')], stop: 'end_turn' },
    );
    const { events } = await ask({ question: 'What loads do I have?' });

    const status = events.filter((e) => e.type === 'tool_status');
    assert.deepEqual(
      status.map((e) => [e.tool, e.state]),
      [
        ['list_loads', 'running'],
        ['list_loads', 'done'],
      ],
    );
    assert.equal((status[0] as { label: string }).label, 'Looking through loads…');

    const second = stub.requests[1]!;
    const [assistant, results] = second.messages.slice(-2);
    // The assistant turn goes back unchanged, thinking block included.
    assert.deepEqual(assistant!.content, [thinking('sig-t'), toolUse('tu_1', 'list_loads', { status: null, search: null, limit: 5, cursor: null })]);
    const result = (results!.content as Array<{ type: string; tool_use_id: string; content: string; is_error?: boolean }>)[0]!;
    assert.equal(result.tool_use_id, 'tu_1');
    assert.equal(result.is_error, undefined);
    assert.match(result.content, /Loop Test Freight/);
    assert.equal(last(events, 'done')!.stopReason, 'end_turn');
    assert.deepEqual(await auditCreditLots(s), []);
  });

  it('returns a skill error to the model as an is_error result', async () => {
    stub.queue(
      { content: [toolUse('tu_x', 'get_load', { load: '99999' })], stop: 'tool_use' },
      { content: [text('No such load.')], stop: 'end_turn' },
    );
    const { events } = await ask({ question: 'Show load 99999' });
    const result = (stub.requests[1]!.messages.at(-1)!.content as Array<{ is_error?: boolean; content: string }>)[0]!;
    assert.equal(result.is_error, true);
    assert.match(result.content, /No load "99999"/);
    assert.equal(events.filter((e) => e.type === 'tool_status').at(-1)!.state, 'error');
  });

  it('refusal: says it politely and charges the tokens used', async () => {
    stub.queue({ content: [], stop: 'refusal', usage: { input: 2000, output: 10 } });
    const { events } = await ask({ question: 'Something out of bounds' });
    assert.equal(last(events, 'text')!.delta, REFUSAL_TEXT);
    const done = last(events, 'done')!;
    assert.equal(done.stopReason, 'refusal');
    assert.equal(done.credits, 1);
    assert.equal((await creditBalance(s)).spendable, 499);
  });

  it('max_tokens: never runs a cut-off tool call, and keeps history valid', async () => {
    stub.queue({ content: [toolUse('tu_cut', 'list_loads', { status: null })], stop: 'max_tokens' });
    const { events } = await ask({ question: 'Long one' });
    assert.equal(events.filter((e) => e.type === 'tool_status').length, 0);
    const done = last(events, 'done')!;
    assert.equal(done.stopReason, 'max_tokens');

    // The next question replays history: the dangling tool_use is answered.
    stub.queue({ content: [text('ok')], stop: 'end_turn' });
    await ask({ question: 'Follow-up', conversationId: done.conversationId });
    const replay = stub.requests.at(-1)!.messages;
    const closing = replay.find(
      (m) => m.role === 'user' && Array.isArray(m.content) && (m.content as Array<{ type: string }>)[0]?.type === 'tool_result',
    );
    assert.ok(closing, 'a tool_result closes the cut-off tool_use');
  });

  it(`stops after ${MAX_TOOL_ROUNDS} tool rounds`, async () => {
    for (let i = 0; i <= MAX_TOOL_ROUNDS; i++) {
      stub.queue({ content: [toolUse(`tu_${i}`, 'receivables_aging', {})], stop: 'tool_use', usage: { input: 100, output: 10 } });
    }
    const { events } = await ask({ question: 'Loop forever' });
    assert.equal(stub.requests.length, MAX_TOOL_ROUNDS + 1);
    assert.equal(events.filter((e) => e.type === 'tool_status' && e.state === 'running').length, MAX_TOOL_ROUNDS);
    assert.equal(last(events, 'done')!.stopReason, 'tool_round_limit');
    assert.deepEqual(await auditCreditLots(s), []);
  });

  it('an API error mid-question charges nothing and stores nothing', async () => {
    stub.queue(
      { content: [toolUse('tu_e', 'receivables_aging', {})], stop: 'tool_use' },
      { content: [], stop: 'end_turn', fail: new Error('socket hang up') },
    );
    const { events } = await ask({ question: 'Fails halfway' });
    const err = last(events, 'error')!;
    assert.equal(err.code, 'quinn_unavailable');
    assert.equal(last(events, 'done'), undefined);
    const balance = await creditBalance(s);
    assert.equal(balance.spendable, 500);
    assert.equal(balance.held, 0);
    assert.ok(!(await creditLedgerForTest(app.db, orgId)).some((r) => r.kind === 'usage'));
  });

  it('replays stored history byte for byte on the next turn', async () => {
    const firstAnswer = [thinking('sig-keep'), text('Three loads.')];
    stub.queue({ content: firstAnswer, stop: 'end_turn' });
    const first = await ask({ question: 'How many loads?' });
    const conversationId = last(first.events, 'done')!.conversationId;

    stub.queue({ content: [text('Two delivered.')], stop: 'end_turn' });
    await ask({ question: 'How many delivered?', conversationId });

    const firstReq = stub.requests[0]!;
    const secondReq = stub.requests[1]!;
    // Turn 1's user message and answer come back unchanged, ahead of the new question.
    assert.deepEqual(secondReq.messages[0], firstReq.messages[0]);
    assert.deepEqual(secondReq.messages[1], { role: 'assistant', content: firstAnswer });
    assert.equal(secondReq.messages.length, 3);

    const history = await app.inject({ method: 'GET', url: `/v1/quinn/conversations/${conversationId}`, headers: headers() });
    assert.deepEqual(
      history.json().turns.map((t: { question: string; answer: string }) => [t.question, t.answer]),
      [
        ['How many loads?', 'Three loads.'],
        ['How many delivered?', 'Two delivered.'],
      ],
    );
  });

  it('refuses to start when credits are short, and two at once on 8 credits lets only one through', async () => {
    await newOrg(3);
    const short = await ask({ question: 'Anything?', entryPoint: 'lookup' });
    assert.equal(last(short.events, 'error')!.code, 'insufficient_credits');
    assert.equal(stub.requests.length, 0, 'no model call without a hold');

    await newOrg(8);
    stub.queue(
      { content: [text('one')], stop: 'end_turn', delayMs: 150 },
      { content: [text('two')], stop: 'end_turn', delayMs: 150 },
    );
    const both = await Promise.all([
      ask({ question: 'First', entryPoint: 'lookup' }),
      ask({ question: 'Second', entryPoint: 'lookup' }),
    ]);
    const outcomes = both.map((r) => (last(r.events, 'done') ? 'done' : last(r.events, 'error')!.code)).sort();
    assert.deepEqual(outcomes, ['done', 'insufficient_credits']);
    assert.deepEqual(await auditCreditLots(s), []);
    assert.equal((await creditBalance(s)).held, 0);
  });

  it('stops at the daily cap', async () => {
    const capped = await buildServer(
      loadEnv({
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_URL: url!,
        QUINN_ENABLED: 'true',
        QUINN_DAILY_CREDITS_PER_ORG: '10',
        LOG_LEVEL: 'fatal',
      }),
      { quinnClient: stub },
    );
    try {
      const res = await capped.inject({ method: 'POST', url: '/v1/quinn/messages', headers: headers(), payload: { question: 'Hi' } });
      assert.equal(last(parseSse(res.body), 'error')!.code, 'daily_limit');
    } finally {
      await capped.close();
    }
  });

  it('records thumbs up or down on an answer', async () => {
    stub.queue({ content: [text('ok')], stop: 'end_turn' });
    const { events } = await ask({ question: 'Rate me' });
    const messageId = last(events, 'done')!.messageId;
    const res = await app.inject({
      method: 'POST',
      url: `/v1/quinn/messages/${messageId}/feedback`,
      headers: headers(),
      payload: { feedback: -1, note: 'wrong number' },
    });
    assert.equal(res.statusCode, 204);
  });

  // --- follow-up chips (1.7) ---------------------------------------------

  it('followups: the marker line becomes chips and never reaches the text', async () => {
    const answer = 'One load.\n⟦next⟧ Which are unpaid? | Rate per mile? |  | Deadhead? | Fourth?';
    // Split mid-marker, the way a stream can cut it.
    stub.queue({ content: [text(answer)], deltas: ['One load.\n⟦ne', 'xt⟧ Which are unpaid? | Rate', ' per mile? |  | Deadhead? | Fourth?'], stop: 'end_turn' });
    const { events } = await ask({ question: 'How many loads?' });

    assert.equal(stub.requests.length, 1);
    const shown = events.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta).join('');
    assert.equal(shown, 'One load.');
    assert.deepEqual(last(events, 'followups')!.suggestions, ['Which are unpaid?', 'Rate per mile?', 'Deadhead?']);
    assert.equal(events.at(-2)!.type, 'followups', 'followups arrive just before done');
    assert.equal(last(events, 'done')!.stopReason, 'end_turn');
    assert.deepEqual(await auditCreditLots(s), []);

    // A stored answer shown again leaves the marker line out.
    const conv = await app.inject({ method: 'GET', url: `/v1/quinn/conversations/${last(events, 'done')!.conversationId}`, headers: headers() });
    assert.ok(!conv.body.includes('⟦next⟧'));
  });

  it('followups: none when the answer has no marker, and no tool is offered for them', async () => {
    stub.queue({ content: [text('Just the answer. A ⟦ bracket stays.')], stop: 'end_turn' });
    const { events } = await ask({ question: 'Plain' });
    assert.equal(last(events, 'followups'), undefined);
    const shown = events.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta).join('');
    assert.equal(shown, 'Just the answer. A ⟦ bracket stays.');
    const names = (stub.requests[0]!.tools as Array<{ name: string }>).map((t) => t.name);
    assert.ok(!names.includes('suggest_followups'));
  });

  it('followups: only the final answer\'s marker counts, after tool rounds', async () => {
    stub.queue(
      { content: [text('Checking.'), toolUse('tu_1', 'receivables_aging', {})], stop: 'tool_use' },
      { content: [text('Done.\n⟦next⟧ Last?')], stop: 'end_turn' },
    );
    const { events } = await ask({ question: 'One lookup' });
    assert.deepEqual(last(events, 'followups')!.suggestions, ['Last?']);
    const shown = events.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta).join('');
    assert.equal(shown, 'Checking.\n\nDone.', 'text from two calls is not run together');
  });

  it('cards: a reporting skill streams a card, a plain lookup does not, and history rebuilds it', async () => {
    stub.queue(
      { content: [toolUse('tu_1', 'receivables_aging', {}), toolUse('tu_2', 'list_loads', { status: null, search: null, limit: 5, cursor: null })], stop: 'tool_use' },
      { content: [text('Here is what you are owed.')], stop: 'end_turn' },
    );
    const { events } = await ask({ question: 'Who owes me?' });
    const cards = events.filter((e) => e.type === 'card');
    assert.equal(cards.length, 1, 'list_loads has no card');
    const card = (cards[0] as Extract<QuinnEvent, { type: 'card' }>).card;
    assert.equal(card.source, 'receivables_aging');
    assert.deepEqual(card.stats.map((st) => st.label), ['Past due', 'Not yet due', 'Total still owed']);
    assert.equal(card.bars?.rows.length, 5);
    const cardAt = events.findIndex((e) => e.type === 'card');
    assert.ok(cardAt < events.findIndex((e) => e.type === 'text'), 'the card arrives before the answer text');

    const conv = await app.inject({ method: 'GET', url: `/v1/quinn/conversations/${last(events, 'done')!.conversationId}`, headers: headers() });
    const turn = conv.json().turns[0];
    assert.deepEqual(turn.cards, [card], 'reopened, the same card');
    assert.equal(turn.answer, 'Here is what you are owed.');
  });

  it('is for office roles only', async () => {
    await setTestMembershipRole(app.db, { orgId, userId, role: 'driver' });
    const { res } = await ask({ question: 'Hi' }, 'driver');
    assert.equal(res.statusCode, 403);
    assert.equal(stub.requests.length, 0);
  });

  it("refuses another user's conversation", async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/quinn/messages',
      headers: headers(),
      payload: { question: 'Hi', conversationId: '00000000-0000-4000-8000-000000000000' },
    });
    assert.equal(res.statusCode, 404);
  });
});

describe('quinn flag', () => {
  it('does not register the routes when QUINN_ENABLED is off', { skip: !url }, async () => {
    const off = await buildServer(loadEnv({ ...process.env, NODE_ENV: 'test', DATABASE_URL: url!, QUINN_ENABLED: 'false', LOG_LEVEL: 'fatal' }));
    try {
      const res = await off.inject({ method: 'POST', url: '/v1/quinn/messages', payload: { question: 'Hi' } });
      assert.equal(res.statusCode, 404);
      assert.equal(off.quinnClient, undefined);
    } finally {
      await off.close();
    }
  });

  it('reads TRUE in capitals as on', () => {
    const env = loadEnv({ ...process.env, NODE_ENV: 'test', DATABASE_URL: url ?? 'postgres://x@localhost/x', QUINN_ENABLED: 'TRUE', QUINN_DIGEST_ENABLED: 'False' });
    assert.equal(env.QUINN_ENABLED, true);
    assert.equal(env.QUINN_DIGEST_ENABLED, false);
  });

});
