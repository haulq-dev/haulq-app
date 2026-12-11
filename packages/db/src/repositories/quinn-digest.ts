/**
 * The weekly "What Quinn noticed" digest: who gets one, the once-a-week
 * marker, and what it cost us. QUINN_BUILD_PLAN.md, "Weekly digest (1.7)".
 *
 * Both the marker and the cost live in `event_log`, so no table of its own.
 * `quinn.digest_claimed` is written before the model call and is what makes
 * the digest at most one per org per week. `quinn.digest` is written after it,
 * by the agent, with the tokens and cost. Carriers are charged nothing.
 */

import { and, eq, gte, isNull, sql } from 'drizzle-orm';
import type { Database } from '../client.ts';
import type { Scope } from '../context.ts';
import { recordEvent } from '../events/record.ts';
import { eventLog } from '../schema/events.ts';
import { orgs } from '../schema/tenancy.ts';
import { withTransaction } from '../transaction.ts';

/** Paying carriers only: we absorb the digest's cost. */
export async function listDigestOrgs(db: Database): Promise<Array<{ id: string; name: string }>> {
  return db
    .select({ id: orgs.id, name: orgs.name })
    .from(orgs)
    .where(and(eq(orgs.status, 'active'), isNull(orgs.deletedAt)));
}

/**
 * Take this org's digest for `week` (a `YYYY-MM-DD` Monday). False when it's
 * already taken. The advisory lock makes two processes asking at once safe.
 */
export async function claimQuinnDigest(s: Scope, week: string): Promise<boolean> {
  return withTransaction(s, async (tx) => {
    await tx.db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`quinn-digest:${s.ctx.orgId}`}, 0))`);
    const [taken] = await tx.db
      .select({ seq: eventLog.seq })
      .from(eventLog)
      .where(
        and(
          eq(eventLog.orgId, s.ctx.orgId),
          eq(eventLog.verb, 'quinn.digest_claimed'),
          sql`${eventLog.data}->>'week' = ${week}`,
        ),
      )
      .limit(1);
    if (taken) return false;
    await recordEvent(tx, 'quinn.digest_claimed', { subjectId: s.ctx.orgId, payload: { week } });
    return true;
  });
}

/** What digests have cost us per org since `since`, for the admin cost view. */
export async function quinnDigestCosts(
  db: Database,
  since: Date,
): Promise<Array<{ orgId: string; digests: number; costMicros: number }>> {
  const rows = await db
    .select({
      orgId: eventLog.orgId,
      digests: sql<number>`count(*)::int`,
      costMicros: sql<number>`coalesce(sum((${eventLog.data}->>'costMicros')::bigint), 0)::bigint`,
    })
    .from(eventLog)
    .where(and(eq(eventLog.verb, 'quinn.digest'), gte(eventLog.occurredAt, since)))
    .groupBy(eventLog.orgId);
  return rows.map((r) => ({ orgId: r.orgId, digests: Number(r.digests), costMicros: Number(r.costMicros) }));
}
