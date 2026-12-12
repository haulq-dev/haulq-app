/**
 * HaulQ's own view of what Quinn costs. QUINN_BUILD_PLAN.md 1.5.
 *
 * **Reads every org.** It takes the database rather than a `Scope`, so only
 * the Basic Auth admin route may call it, never a tenant route.
 *
 * AI cost is `quinn_messages.cost_micros`: each model call's stored token
 * counts priced by `apps/api/src/quinn/pricing.ts` when it was made. A
 * question that errored stores no messages, so whatever Anthropic billed for
 * it is not here; the Anthropic Console is the invoice of record.
 */

import { and, eq, gte, sql } from 'drizzle-orm';
import type { Database } from '../client.ts';
import { creditLedger, creditLots, quinnMessages } from '../schema/quinn.ts';
import { orgs } from '../schema/tenancy.ts';

export interface QuinnSpendRow {
  /** UTC, `YYYY-MM-DD`. */
  day: string;
  orgId: string;
  orgName: string;
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costMicros: number;
}

export async function quinnSpendByDay(db: Database, since: Date): Promise<QuinnSpendRow[]> {
  const day = sql<string>`to_char(${quinnMessages.createdAt} at time zone 'utc', 'YYYY-MM-DD')`;
  const model = sql<string>`coalesce(${quinnMessages.model}, 'unknown')`;
  const total = (column: unknown) => sql<number>`coalesce(sum(${column}), 0)::float8`;
  return db
    .select({
      day,
      orgId: quinnMessages.orgId,
      orgName: orgs.name,
      model,
      calls: sql<number>`count(*)::int`,
      inputTokens: total(quinnMessages.inputTokens),
      outputTokens: total(quinnMessages.outputTokens),
      cacheReadTokens: total(quinnMessages.cacheReadTokens),
      cacheWriteTokens: total(quinnMessages.cacheWriteTokens),
      costMicros: total(quinnMessages.costMicros),
    })
    .from(quinnMessages)
    .innerJoin(orgs, eq(orgs.id, quinnMessages.orgId))
    .where(and(eq(quinnMessages.role, 'assistant'), gte(quinnMessages.createdAt, since)))
    .groupBy(sql`1`, quinnMessages.orgId, orgs.name, quinnMessages.model)
    .orderBy(sql`1 desc`, orgs.name, quinnMessages.model);
}

export interface QuinnCreditRow {
  orgId: string;
  orgName: string;
  /** The ledger kind: grant, usage, refund, chargeback, expire or adjustment. */
  kind: string;
  /** The lot's source: plan, pack or adjustment. */
  source: string | null;
  /** Signed, as the ledger stores it. */
  amount: number;
}

export async function quinnCreditTotals(db: Database, since: Date): Promise<QuinnCreditRow[]> {
  return db
    .select({
      orgId: creditLedger.orgId,
      orgName: orgs.name,
      kind: creditLedger.kind,
      source: creditLots.source,
      amount: sql<number>`sum(${creditLedger.amount})::int`,
    })
    .from(creditLedger)
    .innerJoin(orgs, eq(orgs.id, creditLedger.orgId))
    .leftJoin(creditLots, eq(creditLots.id, creditLedger.lotId))
    .where(gte(creditLedger.createdAt, since))
    .groupBy(creditLedger.orgId, orgs.name, creditLedger.kind, creditLots.source);
}

// ---------------------------------------------------------------------------
// Usage: counts only, never question or answer text. The privacy policy says
// only the person who asked can open a conversation, so this reports how much
// and how well Quinn is used, not what anyone asked.
// ---------------------------------------------------------------------------

export interface QuinnUsage {
  byDay: Array<{ day: string; questions: number; activeUsers: number; activeOrgs: number }>;
  byOrg: Array<{
    orgId: string;
    orgName: string;
    questions: number;
    activeUsers: number;
    thumbsUp: number;
    thumbsDown: number;
    failed: number;
    stopped: number;
  }>;
  /** Lookups Quinn ran, most used first. */
  skills: Array<{ skill: string; calls: number }>;
  models: Array<{ model: string; questions: number }>;
  outcomes: { answered: number; refused: number; cutOff: number; hitToolLimit: number; failed: number; stopped: number };
  feedback: { thumbsUp: number; thumbsDown: number };
}

/**
 * A question is its final assistant message: the one `credits` is set on.
 * Failures and stops leave no message, only a released credit hold.
 */
export async function quinnUsage(db: Database, since: Date): Promise<QuinnUsage> {
  const from = since.toISOString();
  const finals = sql`
    select m.org_id, m.model, m.stop_reason, m.feedback, m.created_at, c.user_id
      from quinn_messages m
      join quinn_conversations c on c.id = m.conversation_id
     where m.role = 'assistant' and m.credits is not null and m.created_at >= ${from}::timestamptz`;

  const [byDay, byOrg, skills, models, outcomes] = await Promise.all([
    db.execute<{ day: string; questions: number; active_users: number; active_orgs: number }>(sql`
      select to_char(f.created_at at time zone 'utc', 'YYYY-MM-DD') as day,
             count(*)::int as questions,
             count(distinct f.user_id)::int as active_users,
             count(distinct f.org_id)::int as active_orgs
        from (${finals}) f
       group by 1 order by 1 desc`),
    db.execute<{
      org_id: string; org_name: string; questions: number; active_users: number;
      thumbs_up: number; thumbs_down: number; failed: number; stopped: number;
    }>(sql`
      with q as (
        select f.org_id,
               count(*)::int as questions,
               count(distinct f.user_id)::int as active_users,
               count(*) filter (where f.feedback = 1)::int as thumbs_up,
               count(*) filter (where f.feedback = -1)::int as thumbs_down
          from (${finals}) f group by f.org_id
      ), h as (
        select org_id,
               count(*) filter (where released_reason = 'error')::int as failed,
               count(*) filter (where released_reason = 'stopped')::int as stopped
          from credit_holds
         where status = 'released' and created_at >= ${from}::timestamptz
         group by org_id
      )
      select o.id as org_id, o.name as org_name,
             coalesce(q.questions, 0) as questions, coalesce(q.active_users, 0) as active_users,
             coalesce(q.thumbs_up, 0) as thumbs_up, coalesce(q.thumbs_down, 0) as thumbs_down,
             coalesce(h.failed, 0) as failed, coalesce(h.stopped, 0) as stopped
        from orgs o
        left join q on q.org_id = o.id
        left join h on h.org_id = o.id
       where q.org_id is not null or h.org_id is not null
       order by questions desc, o.name`),
    db.execute<{ skill: string; calls: number }>(sql`
      select b->>'name' as skill, count(*)::int as calls
        from quinn_messages m, jsonb_array_elements(m.content) b
       where m.role = 'assistant' and m.created_at >= ${from}::timestamptz and b->>'type' = 'tool_use'
       group by 1 order by 2 desc, 1`),
    db.execute<{ model: string; questions: number }>(sql`
      select coalesce(f.model, 'unknown') as model, count(*)::int as questions
        from (${finals}) f group by 1 order by 2 desc, 1`),
    db.execute<{
      answered: number; refused: number; cut_off: number; hit_tool_limit: number;
      thumbs_up: number; thumbs_down: number; failed: number; stopped: number;
    }>(sql`
      select
        (select count(*) from (${finals}) f)::int as answered,
        (select count(*) from (${finals}) f where f.stop_reason = 'refusal')::int as refused,
        (select count(*) from (${finals}) f where f.stop_reason = 'max_tokens')::int as cut_off,
        (select count(*) from (${finals}) f where f.stop_reason = 'tool_use')::int as hit_tool_limit,
        (select count(*) from (${finals}) f where f.feedback = 1)::int as thumbs_up,
        (select count(*) from (${finals}) f where f.feedback = -1)::int as thumbs_down,
        (select count(*) from credit_holds where status = 'released' and released_reason = 'error'
            and created_at >= ${from}::timestamptz)::int as failed,
        (select count(*) from credit_holds where status = 'released' and released_reason = 'stopped'
            and created_at >= ${from}::timestamptz)::int as stopped`),
  ]);

  const o = outcomes[0];
  return {
    byDay: byDay.map((r) => ({ day: r.day, questions: r.questions, activeUsers: r.active_users, activeOrgs: r.active_orgs })),
    byOrg: byOrg.map((r) => ({
      orgId: r.org_id,
      orgName: r.org_name,
      questions: r.questions,
      activeUsers: r.active_users,
      thumbsUp: r.thumbs_up,
      thumbsDown: r.thumbs_down,
      failed: r.failed,
      stopped: r.stopped,
    })),
    skills: skills.map((r) => ({ skill: r.skill, calls: r.calls })),
    models: models.map((r) => ({ model: r.model, questions: r.questions })),
    outcomes: {
      answered: o?.answered ?? 0,
      refused: o?.refused ?? 0,
      cutOff: o?.cut_off ?? 0,
      hitToolLimit: o?.hit_tool_limit ?? 0,
      failed: o?.failed ?? 0,
      stopped: o?.stopped ?? 0,
    },
    feedback: { thumbsUp: o?.thumbs_up ?? 0, thumbsDown: o?.thumbs_down ?? 0 },
  };
}
