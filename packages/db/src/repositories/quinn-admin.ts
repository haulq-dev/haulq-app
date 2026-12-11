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
