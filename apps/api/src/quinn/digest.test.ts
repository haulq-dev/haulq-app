/**
 * The weekly digest, with the SDK and Postmark stubbed. QUINN_BUILD_PLAN.md 1.7.
 *
 * The database tests skip without DATABASE_URL.
 */

import type Anthropic from '@anthropic-ai/sdk';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  addTestMembership,
  createDatabase,
  closeDatabase,
  createLoad,
  createTestOrg,
  createTestUser,
  creditLedgerForTest,
  destroyTestOrg,
  destroyTestUser,
  quinnDigestCosts,
  readTimeline,
  testScope,
  updateLoadStatus,
  type Database,
  type Scope,
} from '@haulq/db';
import type { Email, Mailer } from '../email/postmark.ts';
import { loadEnv } from '../env.ts';
import { buildServer } from '../server.ts';
import type { QuinnModelClient, QuinnStreamParams } from './client.ts';
import { digestWeek, numbersAreFromData, sendDigest, type DigestDeps } from './digest.ts';

const url = process.env['DATABASE_URL'];
const suite = url ? describe : describe.skip;

class StubClient implements QuinnModelClient {
  readonly requests: QuinnStreamParams[] = [];
  summary = 'Load figures look steady. Invoice what you delivered first.';

  stream(params: QuinnStreamParams) {
    this.requests.push(structuredClone(params));
    const summary = this.summary;
    return {
      on() {
        return this;
      },
      async finalMessage() {
        return {
          model: params.model,
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: JSON.stringify({ summary }) }],
          usage: { input_tokens: 600, output_tokens: 80 },
        } as unknown as Anthropic.Beta.BetaMessage;
      },
    };
  }
}

class StubMailer implements Mailer {
  readonly name = 'stub';
  readonly sent: Email[] = [];
  async send(email: Email) {
    this.sent.push(email);
  }
}

describe('quinn digest: the number check', () => {
  const input = 'Revenue: $2,400.00\nOverdue invoices: 3\nDeadhead share: 4.8%';

  it('accepts figures from the data, however they are punctuated', () => {
    assert.ok(numbersAreFromData('You made $2,400 with 3 invoices overdue and 4.8% deadhead.', input));
    assert.ok(numbersAreFromData('One thing to do: chase the overdue invoices.', input));
    // A plain number word counts when its value is in the data.
    assert.ok(numbersAreFromData('Three invoices are overdue.', input));
  });

  it('rejects an invented, rounded, abbreviated or scaled figure', () => {
    for (const bad of [
      'You made $2,500.',
      'About 5% deadhead.',
      'You made $2.4k.',
      'Chase all four invoices.',
      'Twenty-two loads moved.',
      'Deadhead was half your miles.',
      'Revenue of two thousand dollars.',
    ]) {
      assert.equal(numbersAreFromData(bad, input), false, bad);
    }
  });

  it('turns the week over on Monday 13:00 UTC', () => {
    assert.equal(digestWeek(new Date('2026-12-14T12:59:00Z')), '2026-12-07');
    assert.equal(digestWeek(new Date('2026-12-14T13:00:00Z')), '2026-12-14');
    assert.equal(digestWeek(new Date('2026-12-20T23:00:00Z')), '2026-12-14');
  });

  it('is off unless QUINN_DIGEST_ENABLED says so', () => {
    const base = { DATABASE_URL: 'postgres://u:p@localhost:5434/x' };
    assert.equal(loadEnv(base).QUINN_DIGEST_ENABLED, false);
    assert.equal(loadEnv({ ...base, QUINN_DIGEST_ENABLED: 'true' }).QUINN_DIGEST_ENABLED, true);
  });
});

suite('quinn digest', () => {
  let db: Database;
  let client: StubClient;
  let mailer: StubMailer;
  let userId: string;
  let email: string;
  let org: { id: string; name: string };
  let s: Scope;
  const orgIds: string[] = [];

  const deps = (now = new Date('2026-12-15T15:00:00Z')): DigestDeps => ({
    db,
    client,
    mailer,
    webOrigin: 'http://localhost:5173',
    log: { info() {}, warn() {}, error() {} },
    now: () => now,
  });

  async function newOrg(withLoad = true) {
    org = { id: (await createTestOrg(db, 'Digest Carrier')).id, name: 'Digest Carrier' };
    orgIds.push(org.id);
    await addTestMembership(db, { orgId: org.id, userId, role: 'owner' });
    s = testScope(db, org.id, { type: 'user', id: userId });
    if (!withLoad) return;
    const load = await createLoad(s, {
      source: 'csv_import',
      brokerName: 'Digest Freight',
      rate: { amount: 240_000, currency: 'USD' },
      expectedLoadedMiles: 600,
      expectedDeadheadMiles: 30,
      stops: [
        { type: 'pickup', city: 'Wichita', state: 'KS' },
        { type: 'delivery', city: 'Denver', state: 'CO' },
      ],
    });
    await updateLoadStatus(s, load.id, { status: 'delivered', occurredAt: new Date(Date.now() - 10 * 86_400_000).toISOString() });
  }

  before(async () => {
    db = createDatabase({ url: url!, max: 4 });
    ({ id: userId, email } = await createTestUser(db));
  });

  after(async () => {
    for (const id of orgIds) await destroyTestOrg(db, id);
    await destroyTestUser(db, userId);
    await closeDatabase(db);
  });

  beforeEach(async () => {
    client = new StubClient();
    mailer = new StubMailer();
    await newOrg();
  });

  it('sends one email per org per week, from one Haiku call, charging nothing', async () => {
    assert.equal(await sendDigest(deps(), org), 'sent');
    assert.equal(await sendDigest(deps(), org), 'already_done');
    assert.equal(client.requests.length, 1);
    assert.equal(client.requests[0]!.model, 'claude-haiku-5-5');
    assert.equal(client.requests[0]!.tool_choice, undefined);
    assert.match(JSON.stringify(client.requests[0]!.messages), /Digest Freight/);

    assert.deepEqual(mailer.sent.map((m) => m.to), [email]);
    assert.match(mailer.sent[0]!.text, /Delivered but not invoiced: 1/);

    const [run] = (await readTimeline(s)).filter((e) => e.verb === 'quinn.digest');
    assert.equal(run?.actorType, 'agent');
    assert.equal(run?.actorId, 'claude-haiku-5-5');
    const cost = (await quinnDigestCosts(db, new Date(0))).find((c) => c.orgId === org.id);
    // 600 × $0.10 + 80 × $0.50 per million = 100 micro-dollars.
    assert.deepEqual(cost, { orgId: org.id, digests: 1, costMicros: 100 });
    assert.equal((await creditLedgerForTest(db, org.id)).length, 0);

    assert.equal(await sendDigest(deps(new Date('2026-12-22T15:00:00Z')), org), 'sent');
    assert.equal(mailer.sent.length, 2);
  });

  it('two passes at once still make one call', async () => {
    const both = await Promise.all([sendDigest(deps(), org), sendDigest(deps(), org)]);
    assert.deepEqual(both.sort(), ['already_done', 'sent']);
    assert.equal(client.requests.length, 1);
  });

  it('sends nothing when the answer has an invented figure, and still records the cost', async () => {
    client.summary = 'You have $9,999.00 waiting to be invoiced.';
    assert.equal(await sendDigest(deps(), org), 'rejected');
    assert.equal(mailer.sent.length, 0);
    assert.equal((await quinnDigestCosts(db, new Date(0))).find((c) => c.orgId === org.id)?.digests, 1);
    assert.equal(await sendDigest(deps(), org), 'already_done');
  });

  it('makes no call for an org with nothing to report', async () => {
    await newOrg(false);
    assert.equal(await sendDigest(deps(), org), 'nothing_to_say');
    assert.equal(client.requests.length, 0);
  });

  it('does not run in a server without the flag', async () => {
    const app = await buildServer(
      loadEnv({ ...process.env, NODE_ENV: 'test', DATABASE_URL: url!, QUINN_DIGEST_ENABLED: 'false', LOG_LEVEL: 'fatal' }),
      { quinnClient: client, mailer },
    );
    await app.ready();
    await new Promise((r) => setTimeout(r, 200));
    await app.close();
    assert.equal(client.requests.length, 0);
    assert.equal(mailer.sent.length, 0);
  });
});
