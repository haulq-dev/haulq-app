/**
 * Quinn credits: grants, holds, charges. QUINN_BUILD_PLAN.md, "Credit model in code".
 *
 * The lifecycle of one question:
 *
 *   1. `placeHold` before the first model call. It refuses unless spendable
 *      credits, minus every other active hold, cover the route's cap, and
 *      unless the org is under its daily cap.
 *   2. The question runs (one or more model calls).
 *   3. `settleHold` charges the summed cost once, spending plan lots first,
 *      then packs by earliest expiry, then adjustments. One ledger row per lot
 *      touched, one `quinn.charged` event with the agent as actor.
 *      Or `releaseHold` if the question errored: errors charge nothing.
 *   4. `sweepStaleHolds` releases a hold left active for 10 minutes, so a
 *      process that died mid-question doesn't lock credits forever.
 *
 * Both writes that read the balance (`placeHold`, `settleHold`) start with
 * `SELECT ... FOR UPDATE` on the org's lots, in id order. Two questions from
 * two tabs therefore run one after the other through the balance check, and
 * the second sees the first's hold.
 *
 * Read by 1.4 (Stripe grants: `grantCredits`), 1.5 (balance chip:
 * `creditBalance`) and the demo milestone (comp lot: `grantCredits` with
 * source 'adjustment').
 */

import { and, asc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { Database } from '../client.ts';
import type { Scope } from '../context.ts';
import { recordEvent } from '../events/record.ts';
import { creditHolds, creditLedger, creditLots } from '../schema/quinn.ts';
import { withTransaction } from '../transaction.ts';

export type CreditSource = 'plan' | 'pack' | 'adjustment';
export type CreditLot = typeof creditLots.$inferSelect;

export class CreditError extends Error {
  readonly code: 'insufficient_credits' | 'daily_limit' | 'hold_already_settled' | 'hold_not_found';
  readonly explanation: string;

  constructor(code: CreditError['code'], explanation: string) {
    super(explanation);
    this.name = 'CreditError';
    this.code = code;
    this.explanation = explanation;
  }
}

/** Lots that can still be spent: not empty, not expired. */
function spendableLots(orgId: string) {
  return and(
    eq(creditLots.orgId, orgId),
    gt(creditLots.remaining, 0),
    or(isNull(creditLots.expiresAt), gt(creditLots.expiresAt, sql`now()`)),
  );
}

/** Start of today, UTC. The daily cap resets at midnight UTC. */
const START_OF_DAY = sql`date_trunc('day', now() at time zone 'utc') at time zone 'utc'`;

// ---------------------------------------------------------------------------
// Grants
// ---------------------------------------------------------------------------

export interface GrantCreditsInput {
  source: CreditSource;
  credits: number;
  expiresAt?: Date | null | undefined;
  stripeRef?: string | undefined;
  stripeEventId?: string | undefined;
  note?: string | undefined;
}

/** Add a lot and its `grant` ledger row. 1.4's webhooks and the demo's comp lot call this. */
export async function grantCredits(s: Scope, input: GrantCreditsInput): Promise<{ lotId: string }> {
  if (!Number.isInteger(input.credits) || input.credits <= 0) {
    throw new Error(`grantCredits needs a positive whole number of credits, got ${input.credits}`);
  }
  return withTransaction(s, async (tx) => {
    const [lot] = await tx.db
      .insert(creditLots)
      .values({
        orgId: tx.ctx.orgId,
        source: input.source,
        granted: input.credits,
        remaining: input.credits,
        expiresAt: input.expiresAt ?? null,
        stripeRef: input.stripeRef ?? null,
        note: input.note ?? null,
      })
      .returning({ id: creditLots.id });
    if (!lot) throw new Error('credit_lots insert returned nothing');

    await tx.db.insert(creditLedger).values({
      orgId: tx.ctx.orgId,
      lotId: lot.id,
      kind: 'grant',
      amount: input.credits,
      stripeEventId: input.stripeEventId ?? null,
      note: input.note ?? null,
    });

    await recordEvent(tx, 'credits.granted', {
      subjectId: lot.id,
      payload: {
        source: input.source,
        credits: input.credits,
        expiresAt: input.expiresAt?.toISOString() ?? null,
      },
    });

    return { lotId: lot.id };
  });
}

// ---------------------------------------------------------------------------
// Balance
// ---------------------------------------------------------------------------

export interface CreditBalance {
  /** Credits in unexpired lots. */
  spendable: number;
  /** Reserved by questions running right now. */
  held: number;
  /** `spendable - held`, floored at zero. What a new question can draw on. */
  available: number;
  /** Charged since midnight UTC, against `QUINN_DAILY_CREDITS_PER_ORG`. */
  usedToday: number;
  /** Earliest expiry among spendable lots, for "refreshes on ...". */
  nextExpiresAt: string | null;
}

export async function creditBalance(s: Scope): Promise<CreditBalance> {
  const [lots] = await s.db
    .select({
      spendable: sql<number>`coalesce(sum(${creditLots.remaining}), 0)::int`,
      nextExpiresAt: sql<Date | null>`min(${creditLots.expiresAt})`,
    })
    .from(creditLots)
    .where(spendableLots(s.ctx.orgId));
  const held = await activeHeld(s);
  const usedToday = await creditsUsedToday(s);
  const spendable = Number(lots?.spendable ?? 0);
  const next = lots?.nextExpiresAt;
  return {
    spendable,
    held,
    available: Math.max(0, spendable - held),
    usedToday,
    nextExpiresAt: next ? new Date(next).toISOString() : null,
  };
}

async function activeHeld(s: Scope): Promise<number> {
  const [row] = await s.db
    .select({ held: sql<number>`coalesce(sum(${creditHolds.credits}), 0)::int` })
    .from(creditHolds)
    .where(and(eq(creditHolds.orgId, s.ctx.orgId), eq(creditHolds.status, 'active')));
  return Number(row?.held ?? 0);
}

export async function creditsUsedToday(s: Scope): Promise<number> {
  const [row] = await s.db
    .select({ used: sql<number>`coalesce(-sum(${creditLedger.amount}), 0)::int` })
    .from(creditLedger)
    .where(
      and(
        eq(creditLedger.orgId, s.ctx.orgId),
        eq(creditLedger.kind, 'usage'),
        sql`${creditLedger.createdAt} >= ${START_OF_DAY}`,
      ),
    );
  return Number(row?.used ?? 0);
}

/** Lock the org's spendable lots, in id order so two lockers can't deadlock. */
async function lockSpendableLots(s: Scope): Promise<CreditLot[]> {
  return s.db
    .select()
    .from(creditLots)
    .where(spendableLots(s.ctx.orgId))
    .orderBy(asc(creditLots.id))
    .for('update');
}

// ---------------------------------------------------------------------------
// Holds
// ---------------------------------------------------------------------------

export interface PlaceHoldInput {
  credits: number;
  route: string;
  userId?: string | undefined;
  /** `QUINN_DAILY_CREDITS_PER_ORG`. */
  dailyCap: number;
}

/**
 * Reserve credits for a question, or throw `CreditError`.
 *
 * `insufficient_credits` when spendable minus active holds is under the cap;
 * `daily_limit` when today's usage plus active holds plus this hold would pass
 * the daily cap.
 */
export async function placeHold(s: Scope, input: PlaceHoldInput): Promise<{ holdId: string }> {
  return withTransaction(s, async (tx) => {
    const lots = await lockSpendableLots(tx);
    const spendable = lots.reduce((sum, l) => sum + l.remaining, 0);
    const held = await activeHeld(tx);

    if (spendable - held < input.credits) {
      throw new CreditError(
        'insufficient_credits',
        spendable === 0
          ? "You're out of Quinn credits."
          : `Quinn needs ${input.credits} credits free to start this question and ${Math.max(0, spendable - held)} are free right now.`,
      );
    }

    const usedToday = await creditsUsedToday(tx);
    if (usedToday + held + input.credits > input.dailyCap) {
      throw new CreditError('daily_limit', "Quinn's daily limit is reached. It resets at midnight UTC.");
    }

    const [hold] = await tx.db
      .insert(creditHolds)
      .values({
        orgId: tx.ctx.orgId,
        credits: input.credits,
        route: input.route,
        userId: input.userId ?? null,
      })
      .returning({ id: creditHolds.id });
    if (!hold) throw new Error('credit_holds insert returned nothing');
    return { holdId: hold.id };
  });
}

/** Release a hold without charging. Errors charge nothing. No-op if it is no longer active. */
export async function releaseHold(s: Scope, holdId: string, reason: string): Promise<void> {
  await s.db
    .update(creditHolds)
    .set({ status: 'released', releasedReason: reason, closedAt: new Date() })
    .where(
      and(eq(creditHolds.id, holdId), eq(creditHolds.orgId, s.ctx.orgId), eq(creditHolds.status, 'active')),
    );
}

export interface SettleHoldInput {
  holdId: string;
  /** What the question cost, in credits. At least 1. */
  credits: number;
  /** The answer's final `quinn_messages` row. */
  messageId: string;
  model: string;
  route: string;
  modelCalls: number;
  costMicros: number;
  stopReason: string;
  onBehalfOfUserId?: string | undefined;
}

export interface SettleHoldResult {
  /** Credits actually taken from lots. */
  charged: number;
  /** Cost the lots couldn't cover. Non-zero only when a question ran past its hold and the balance. */
  shortfall: number;
}

/**
 * Charge a question and close its hold.
 *
 * Charges even if the sweeper already released the hold: the hold only
 * reserved credits, and the tokens were used. Refuses to charge a hold twice.
 */
export async function settleHold(s: Scope, input: SettleHoldInput): Promise<SettleHoldResult> {
  if (!Number.isInteger(input.credits) || input.credits < 1) {
    throw new Error(`settleHold needs a positive whole number of credits, got ${input.credits}`);
  }
  return withTransaction(s, async (tx) => {
    // Lots first, then the hold: the same order `placeHold` takes them in.
    const lots = await lockSpendableLots(tx);

    const [hold] = await tx.db
      .select({ status: creditHolds.status })
      .from(creditHolds)
      .where(and(eq(creditHolds.id, input.holdId), eq(creditHolds.orgId, tx.ctx.orgId)))
      .for('update');
    if (!hold) throw new CreditError('hold_not_found', 'That Quinn question has no credit hold.');
    if (hold.status === 'settled') {
      throw new CreditError('hold_already_settled', 'That Quinn question was already charged.');
    }

    // Plan lots first, then packs by earliest expiry, then adjustments.
    const rank: Record<string, number> = { plan: 0, pack: 1, adjustment: 2 };
    const ordered = [...lots].sort(
      (a, b) =>
        (rank[a.source] ?? 3) - (rank[b.source] ?? 3) ||
        (a.expiresAt?.getTime() ?? Infinity) - (b.expiresAt?.getTime() ?? Infinity) ||
        a.createdAt.getTime() - b.createdAt.getTime(),
    );

    let owed = input.credits;
    for (const lot of ordered) {
      if (owed === 0) break;
      const take = Math.min(owed, lot.remaining);
      await tx.db
        .update(creditLots)
        .set({ remaining: lot.remaining - take })
        .where(eq(creditLots.id, lot.id));
      await tx.db.insert(creditLedger).values({
        orgId: tx.ctx.orgId,
        lotId: lot.id,
        kind: 'usage',
        amount: -take,
        messageId: input.messageId,
        holdId: input.holdId,
      });
      owed -= take;
    }

    await tx.db
      .update(creditHolds)
      .set({ status: 'settled', closedAt: new Date() })
      .where(eq(creditHolds.id, input.holdId));

    const agent: Scope = {
      db: tx.db,
      ctx: {
        ...tx.ctx,
        actor: {
          type: 'agent',
          model: input.model,
          ...(input.onBehalfOfUserId ? { onBehalfOfUserId: input.onBehalfOfUserId } : {}),
        },
      },
    };
    await recordEvent(agent, 'quinn.charged', {
      subjectId: input.messageId,
      payload: {
        credits: input.credits - owed,
        model: input.model,
        route: input.route,
        modelCalls: input.modelCalls,
        costMicros: input.costMicros,
        stopReason: input.stopReason,
      },
    });

    return { charged: input.credits - owed, shortfall: owed };
  });
}

/**
 * Release holds left active longer than `olderThanMinutes`, in every org.
 *
 * A system job, so it takes the raw `Database`. A hold that old means the
 * process running the question died; a live question settles in seconds.
 */
export async function sweepStaleHolds(db: Database, olderThanMinutes = 10): Promise<number> {
  const rows = await db
    .update(creditHolds)
    .set({ status: 'released', releasedReason: 'stale', closedAt: new Date() })
    .where(
      and(
        eq(creditHolds.status, 'active'),
        lt(creditHolds.createdAt, sql`now() - ${`${olderThanMinutes} minutes`}::interval`),
      ),
    )
    .returning({ id: creditHolds.id });
  return rows.length;
}

// ---------------------------------------------------------------------------
// Removal: expiry, refunds, chargebacks (1.4)
// ---------------------------------------------------------------------------

export interface RemoveLotInput {
  lotId: string;
  stripeEventId?: string | undefined;
  note?: string | undefined;
}

/**
 * Take whatever is left of one lot, with a signed ledger row recording it.
 * Returns the credits removed; 0 (and no row) when the lot is already empty.
 */
async function removeLot(
  s: Scope,
  input: RemoveLotInput,
  kind: 'expire' | 'refund' | 'chargeback',
): Promise<number> {
  return withTransaction(s, async (tx) => {
    const [lot] = await tx.db
      .select({ remaining: creditLots.remaining })
      .from(creditLots)
      .where(and(eq(creditLots.id, input.lotId), eq(creditLots.orgId, tx.ctx.orgId)))
      .for('update');
    if (!lot || lot.remaining === 0) return 0;

    await tx.db.update(creditLots).set({ remaining: 0 }).where(eq(creditLots.id, input.lotId));
    await tx.db.insert(creditLedger).values({
      orgId: tx.ctx.orgId,
      lotId: input.lotId,
      kind,
      amount: -lot.remaining,
      stripeEventId: input.stripeEventId ?? null,
      note: input.note ?? null,
    });
    await recordEvent(tx, 'credits.removed', {
      subjectId: input.lotId,
      payload: { reason: kind, credits: lot.remaining },
    });
    return lot.remaining;
  });
}

export async function expireLot(s: Scope, input: RemoveLotInput): Promise<number> {
  return removeLot(s, input, 'expire');
}

export async function revokeLot(
  s: Scope,
  input: RemoveLotInput & { reason: 'refund' | 'chargeback' },
): Promise<number> {
  return removeLot(s, input, input.reason);
}

/** All the org's plan lots, locked in id order like `lockSpendableLots`. */
export async function lockPlanLots(s: Scope): Promise<CreditLot[]> {
  return s.db
    .select()
    .from(creditLots)
    .where(and(eq(creditLots.orgId, s.ctx.orgId), eq(creditLots.source, 'plan')))
    .orderBy(asc(creditLots.id))
    .for('update');
}

/**
 * The lot a Stripe object paid for, in whichever org. For webhooks, which know
 * the payment but not the tenant.
 */
export async function findCreditLotByStripeRef(
  db: Database,
  source: CreditSource,
  stripeRef: string,
): Promise<CreditLot | undefined> {
  const [lot] = await db
    .select()
    .from(creditLots)
    .where(and(eq(creditLots.source, source), eq(creditLots.stripeRef, stripeRef)))
    .limit(1);
  return lot;
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

export interface LotMismatch {
  lotId: string;
  remaining: number;
  ledgerSum: number;
}

/**
 * Lots whose `remaining` disagrees with the sum of their ledger rows. Empty
 * when the books balance. The invariant the 1.3 tests check after every
 * charge, and what an admin check would run.
 */
export async function auditCreditLots(s: Scope): Promise<LotMismatch[]> {
  const lots = await s.db
    .select({ id: creditLots.id, remaining: creditLots.remaining })
    .from(creditLots)
    .where(eq(creditLots.orgId, s.ctx.orgId));
  if (lots.length === 0) return [];
  const sums = await s.db
    .select({
      lotId: creditLedger.lotId,
      total: sql<number>`coalesce(sum(${creditLedger.amount}), 0)::int`,
    })
    .from(creditLedger)
    .where(and(eq(creditLedger.orgId, s.ctx.orgId), inArray(creditLedger.lotId, lots.map((l) => l.id))))
    .groupBy(creditLedger.lotId);
  const byLot = new Map(sums.map((r) => [r.lotId, Number(r.total)]));
  return lots
    .map((l) => ({ lotId: l.id, remaining: l.remaining, ledgerSum: byLot.get(l.id) ?? 0 }))
    .filter((m) => m.remaining !== m.ledgerSum);
}
