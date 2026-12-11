/**
 * Track — Phase 2a.
 *
 * PHASE_2_PLAN.md section 4's exit gate, split into what this file owns:
 * issuing and validating the two token-linked routes (a driver's check-in,
 * a broker's read-only tracking page) and writing what they report — a
 * stop's detention-evidence timestamps, and a truck's position.
 *
 * Both link kinds reuse the token-hash shape `repositories/members.ts`
 * already established for invitations: a random token, only its sha256
 * stored, looked up by hash rather than scanned. The one thing this file
 * adds is a third actor shape neither invitations nor webhooks needed — a
 * driver holding a check-in link is not a HaulQ user (no Clerk account,
 * `drivers.userId` stays null, see `schema/fleet.ts`'s header) and not a
 * cron job either. `recordStopCheckin` and `recordCheckinPosition` write as
 * `{ type: 'integration', provider: 'driver_checkin_link' }`, the same
 * family `postmark-inbound.ts` already uses for an external actor that
 * authenticates by possessing a secret rather than by signing in.
 *
 * Two write paths now exist for the same stop-milestone report, on purpose,
 * not as debt nobody decided on: `recordStopCheckin`/`undoStopCheckin` for
 * the anonymous link above, and `recordStopCheckinAsDriver`/
 * `undoStopCheckinAsDriver` for a driver acting through a real, linked
 * account (`routes/loads.ts` calls the latter once `driverIdForUser`
 * resolves and the caller is confirmed to own the load). Both end up in
 * `applyStopCheckin`/`applyUndoStopCheckin` — the only difference is which
 * actor gets attributed on `load_stop.checkin`. The anonymous path stays
 * live indefinitely as the fallback for a driver not yet linked to an
 * account, a sub-hauler, or anyone reached only by text message — this is
 * not a migration in progress.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Database } from '../client.ts';
import type { Scope } from '../context.ts';
import { eventLog } from '../schema/events.ts';
import { recordEvent } from '../events/record.ts';
import { estimatedArrival } from '../geo.ts';
import { brokers } from '../schema/brokers.ts';
import { drivers, trucks } from '../schema/fleet.ts';
import { loads, loadStops } from '../schema/loads.ts';
import { orgs } from '../schema/tenancy.ts';
import { loadCheckinLinks, loadVisibilityLinks, truckPositions } from '../schema/track.ts';
import { withTransaction } from '../transaction.ts';

export type StopMilestone = 'arrived' | 'loading_started' | 'loading_ended' | 'departed';
export type TrackedStop = typeof loadStops.$inferSelect;
export type TruckPosition = typeof truckPositions.$inferSelect;

export class TrackError extends Error {
  readonly code: string;
  readonly explanation: string;

  constructor(code: string, message: string, explanation: string) {
    super(message);
    this.name = 'TrackError';
    this.code = code;
    this.explanation = explanation;
  }
}

/**
 * Long enough to outlast any single load — the plan's own estimate puts a
 * load's active window in days, not weeks — with a wide margin rather than
 * a load-by-load computed expiry. Revoking (or re-issuing, which supersedes)
 * is the tool for ending one sooner.
 */
const CHECKIN_LINK_TTL_DAYS = 45;

const hashToken = (token: string): string =>
  createHash('sha256').update(token).digest('hex');

/**
 * Crockford's base32 alphabet — no `I`, `L`, `O`, `U`, so nothing a driver
 * reads back sounds like a digit it isn't (`I`/`1`, `O`/`0`) and nothing
 * spells out sideways. A real, established alphabet rather than an
 * invented one, same reasoning this codebase already applies to not
 * hand-rolling sealed-box crypto in `credential-crypto.ts`.
 */
const CHECKIN_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * 8 characters from a 32-symbol alphabet is 2^40 combinations — the length
 * a driver can read aloud or type on a phone keyboard without losing their
 * place, chosen deliberately over the previous 32-byte token that made this
 * exact request necessary. Short enough to matter for brute-forcing only
 * because the link the code replaces lives 45 days; `publicTrackRouteLimit`
 * in `routes/track.ts` is the other half of that trade, not a separate
 * concern — see its own note.
 */
export function generateCheckinCode(): string {
  const bytes = randomBytes(8);
  let code = '';
  for (const byte of bytes) {
    code += CHECKIN_CODE_ALPHABET[byte % CHECKIN_CODE_ALPHABET.length];
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/**
 * What a driver actually typed, back to what was hashed at issue time — a
 * pasted "k4h7 qx2m" or "k4h7-qx2m" or "K4H7QX2M" all have to reach
 * `findCheckinLink` as the same value. Never applied to a visibility
 * link's token: that one is clicked from a link, never typed, and stays at
 * full entropy with its original case and alphabet intact.
 */
const normalizeCheckinCode = (raw: string): string =>
  raw.toUpperCase().replace(/[^0-9A-Z]/g, '');

const MILESTONE_COLUMN = {
  arrived: 'arrivedAt',
  loading_started: 'loadingStartedAt',
  loading_ended: 'loadingEndedAt',
  departed: 'departedAt',
} as const satisfies Record<StopMilestone, keyof typeof loadStops.$inferSelect>;

// ---------------------------------------------------------------------------
// Driver check-in links
// ---------------------------------------------------------------------------

export type CheckinLink = Omit<typeof loadCheckinLinks.$inferSelect, 'tokenHash'>;

export interface CheckinLinkResult {
  link: CheckinLink;
  /** Returned once and never again — only the hash is stored. Same contract `inviteMember` gives its token. */
  token: string;
}

export async function issueCheckinLink(
  s: Scope,
  loadId: string,
  input: { driverId?: string | undefined } = {},
): Promise<CheckinLinkResult> {
  return withTransaction(s, async (tx) => {
    const [load] = await tx.db
      .select({ id: loads.id, reference: loads.reference })
      .from(loads)
      .where(and(eq(loads.id, loadId), eq(loads.orgId, tx.ctx.orgId)));

    if (!load) {
      throw new TrackError('not_found', `load ${loadId} not found`, 'That load no longer exists.');
    }

    if (input.driverId) {
      const [driver] = await tx.db
        .select({ id: drivers.id })
        .from(drivers)
        .where(and(eq(drivers.id, input.driverId), eq(drivers.orgId, tx.ctx.orgId)));
      if (!driver) {
        throw new TrackError(
          'driver_not_found',
          `driver ${input.driverId} not in org`,
          'That driver is not on this account.',
        );
      }
    }

    // Re-issuing supersedes rather than stacking — same reasoning
    // `inviteMember` uses: two live links for one load means the older one
    // still works after the newer is meant to have replaced it.
    await tx.db
      .update(loadCheckinLinks)
      .set({ revokedAt: new Date() })
      .where(and(eq(loadCheckinLinks.loadId, loadId), isNull(loadCheckinLinks.revokedAt)));

    // The display form keeps its dash; the hash is of the normalized form,
    // so a driver's pasted "k4h7qx2m" (no dash, lowercase) hashes to the
    // same value this row was stored under. See `normalizeCheckinCode`.
    const code = generateCheckinCode();

    const [row] = await tx.db
      .insert(loadCheckinLinks)
      .values({
        orgId: tx.ctx.orgId,
        loadId,
        driverId: input.driverId ?? null,
        tokenHash: hashToken(normalizeCheckinCode(code)),
        createdByUserId: tx.ctx.actor.type === 'user' ? tx.ctx.actor.id : null,
        expiresAt: new Date(Date.now() + CHECKIN_LINK_TTL_DAYS * 86_400_000),
      })
      .returning();

    if (!row) throw new Error('checkin link insert returned nothing');

    await recordEvent(tx, 'track.checkin_link_issued', {
      subjectId: loadId,
      payload: { reference: load.reference },
    });

    const { tokenHash: _hash, ...link } = row;
    return { link, token: code };
  });
}

export async function revokeCheckinLink(s: Scope, loadId: string): Promise<void> {
  await withTransaction(s, async (tx) => {
    const [load] = await tx.db
      .select({ reference: loads.reference })
      .from(loads)
      .where(and(eq(loads.id, loadId), eq(loads.orgId, tx.ctx.orgId)));
    if (!load) {
      throw new TrackError('not_found', `load ${loadId} not found`, 'That load no longer exists.');
    }

    const rows = await tx.db
      .update(loadCheckinLinks)
      .set({ revokedAt: new Date() })
      .where(and(eq(loadCheckinLinks.loadId, loadId), isNull(loadCheckinLinks.revokedAt)))
      .returning({ id: loadCheckinLinks.id });
    if (rows.length === 0) return;

    await recordEvent(tx, 'track.checkin_link_revoked', {
      subjectId: loadId,
      payload: { reference: load.reference },
    });
  });
}

/**
 * Look up a live check-in link by its raw token.
 *
 * Same shape as `previewInvitation`: runs without a tenant, looked up by
 * hash rather than scanned, `timingSafeEqual` on the final comparison even
 * though the hash lookup already removes the timing signal.
 */
async function findCheckinLink(
  db: Database,
  token: string,
): Promise<{ orgId: string; loadId: string; driverId: string | null }> {
  const hash = hashToken(normalizeCheckinCode(token));

  const [row] = await db
    .select({ link: loadCheckinLinks })
    .from(loadCheckinLinks)
    .where(eq(loadCheckinLinks.tokenHash, hash));

  if (!row) {
    throw new TrackError(
      'invalid_token',
      'no checkin link for token',
      'That link is not valid. Ask your dispatcher to send a new one.',
    );
  }

  const stored = Buffer.from(row.link.tokenHash, 'hex');
  const offered = Buffer.from(hash, 'hex');
  if (stored.length !== offered.length || !timingSafeEqual(stored, offered)) {
    throw new TrackError('invalid_token', 'token hash mismatch', 'That link is not valid.');
  }

  if (row.link.revokedAt) {
    throw new TrackError(
      'revoked',
      'checkin link revoked',
      'This link was withdrawn. Ask your dispatcher to send a new one.',
    );
  }
  if (row.link.expiresAt.getTime() < Date.now()) {
    throw new TrackError(
      'expired',
      'checkin link expired',
      'This link has expired. Ask your dispatcher to send a new one.',
    );
  }

  return { orgId: row.link.orgId, loadId: row.link.loadId, driverId: row.link.driverId };
}

export interface CheckinStop {
  id: string;
  seq: number;
  type: string;
  city: string;
  state: string;
  facilityName: string | null;
  windowStart: Date | null;
  windowEnd: Date | null;
  arrivedAt: Date | null;
  loadingStartedAt: Date | null;
  loadingEndedAt: Date | null;
  departedAt: Date | null;
}

export interface CheckinPreview {
  loadReference: number;
  status: string;
  truckLabel: string | null;
  stops: CheckinStop[];
}

/** What a driver sees before tapping anything. Unauthenticated by design — the token is the authority. */
export async function previewCheckin(db: Database, token: string): Promise<CheckinPreview> {
  const found = await findCheckinLink(db, token);

  const [row] = await db
    .select({
      reference: loads.reference,
      status: loads.status,
      truckLabel: trucks.label,
    })
    .from(loads)
    .leftJoin(trucks, eq(trucks.id, loads.truckId))
    .where(eq(loads.id, found.loadId));

  if (!row) throw new TrackError('not_found', 'load gone', 'That load no longer exists.');

  const stops = await db
    .select({
      id: loadStops.id,
      seq: loadStops.seq,
      type: loadStops.type,
      city: loadStops.city,
      state: loadStops.state,
      facilityName: loadStops.facilityName,
      windowStart: loadStops.windowStart,
      windowEnd: loadStops.windowEnd,
      arrivedAt: loadStops.arrivedAt,
      loadingStartedAt: loadStops.loadingStartedAt,
      loadingEndedAt: loadStops.loadingEndedAt,
      departedAt: loadStops.departedAt,
    })
    .from(loadStops)
    .where(eq(loadStops.loadId, found.loadId))
    .orderBy(loadStops.seq);

  return { loadReference: row.reference, status: row.status, truckLabel: row.truckLabel, stops };
}

/**
 * A driver reports one checkpoint on one stop.
 *
 * No ordering enforced between milestones — a driver taps whichever button
 * matches what just happened, and a spotty connection means "loading
 * started" can arrive after "loading ended" was already sent and retried.
 * Refusing an out-of-order report would strand the driver with no fix; the
 * timestamps stand on their own and a carrier reading `load_stops` sees
 * exactly what was tapped, when.
 */
/**
 * The write both `recordStopCheckin` (anonymous token) and
 * `recordStopCheckinAsDriver` (an authenticated driver's own account) share
 * — everything past establishing *which* load and *which* actor is making
 * the report. Split out so the two callers differ only in how they got
 * here: a token's `findCheckinLink` result, or a route that already
 * resolved and verified the caller's own `Scope`.
 */
async function applyStopCheckin(
  s: Scope,
  args: {
    loadId: string;
    stopId: string;
    milestone: StopMilestone;
    occurredAt?: string | undefined;
  },
): Promise<{ stop: TrackedStop }> {
  return withTransaction(s, async (tx) => {
    const [stop] = await tx.db
      .select()
      .from(loadStops)
      .where(and(eq(loadStops.id, args.stopId), eq(loadStops.loadId, args.loadId)));

    if (!stop) {
      throw new TrackError(
        'not_found',
        `stop ${args.stopId} not on load ${args.loadId}`,
        'That stop is not on this load.',
      );
    }

    const [load] = await tx.db
      .select({ reference: loads.reference })
      .from(loads)
      .where(eq(loads.id, args.loadId));
    if (!load) throw new Error('load for stop checkin is gone');

    const at = args.occurredAt ? new Date(args.occurredAt) : new Date();
    const column = MILESTONE_COLUMN[args.milestone];

    const [updated] = await tx.db
      .update(loadStops)
      .set({
        [column]: at,
        ...(args.milestone === 'arrived' ? { arrivalSource: 'driver_app' } : {}),
        updatedAt: new Date(),
      })
      .where(eq(loadStops.id, stop.id))
      .returning();
    if (!updated) throw new Error('stop checkin update returned nothing');

    await recordEvent(tx, 'load_stop.checkin', {
      subjectId: args.loadId,
      payload: {
        reference: load.reference,
        stopSeq: stop.seq,
        stopType: stop.type,
        city: stop.city,
        state: stop.state,
        milestone: args.milestone,
      },
    });

    return { stop: updated };
  });
}

export async function recordStopCheckin(
  db: Database,
  args: {
    token: string;
    stopId: string;
    milestone: StopMilestone;
    occurredAt?: string | undefined;
    correlationId: string;
  },
): Promise<{ stop: TrackedStop }> {
  const found = await findCheckinLink(db, args.token);

  const s: Scope = {
    ctx: {
      orgId: found.orgId,
      actor: { type: 'integration', provider: 'driver_checkin_link' },
      correlationId: args.correlationId,
    },
    db,
  };

  return applyStopCheckin(s, {
    loadId: found.loadId,
    stopId: args.stopId,
    milestone: args.milestone,
    occurredAt: args.occurredAt,
  });
}

/**
 * Same write, for a driver reporting through their own signed-in account
 * rather than an anonymous check-in link. The caller (`routes/loads.ts`)
 * has already resolved `s` from the request's real session and confirmed
 * this load is assigned to this driver — so `load_stop.checkin` records
 * `s.ctx.actor` as the actual `user`, not `driver_checkin_link`.
 */
export async function recordStopCheckinAsDriver(
  s: Scope,
  args: { loadId: string; stopId: string; milestone: StopMilestone; occurredAt?: string | undefined },
): Promise<{ stop: TrackedStop }> {
  return applyStopCheckin(s, args);
}

/**
 * Long enough to fix a genuine mis-tap, short enough that it cannot rewrite
 * a milestone a broker's tracking page or a dispatcher has already relied
 * on. Enforced here, not just hidden client-side — the check-in link is the
 * only authorization a driver holds, so the window has to be a real
 * server-side rule, not a UI convention the app could be talked out of.
 */
export const CHECKIN_UNDO_WINDOW_MS = 10 * 60_000;

/**
 * Undoes a driver's own mis-tap, within `CHECKIN_UNDO_WINDOW_MS` of tapping
 * it. Not a general correction tool — `recordStopCheckin`'s own header
 * explains why no ordering is enforced between milestones, and the same
 * reasoning applies here: this clears a timestamp back to null so the
 * driver can tap the right button, it does not let anyone dispute what
 * actually happened once the window has passed. `load_stop.checkin_undone`
 * is a real event, not a silent rollback — the timeline shows both the tap
 * and the undo, same as it would for a person watching over the driver's
 * shoulder.
 */
/** Shared by `undoStopCheckin` (anonymous token) and `undoStopCheckinAsDriver` — see `applyStopCheckin`'s own note on the split. */
async function applyUndoStopCheckin(
  s: Scope,
  args: { loadId: string; stopId: string; milestone: StopMilestone },
): Promise<{ stop: TrackedStop }> {
  return withTransaction(s, async (tx) => {
    const [stop] = await tx.db
      .select()
      .from(loadStops)
      .where(and(eq(loadStops.id, args.stopId), eq(loadStops.loadId, args.loadId)));

    if (!stop) {
      throw new TrackError(
        'not_found',
        `stop ${args.stopId} not on load ${args.loadId}`,
        'That stop is not on this load.',
      );
    }

    const column = MILESTONE_COLUMN[args.milestone];
    const at = stop[column] as Date | null;

    if (!at) {
      throw new TrackError(
        'not_set',
        `stop ${args.stopId} has no ${args.milestone} to undo`,
        'That has not been reported yet, so there is nothing to undo.',
      );
    }

    if (Date.now() - at.getTime() > CHECKIN_UNDO_WINDOW_MS) {
      throw new TrackError(
        'undo_window_passed',
        `stop ${args.stopId}'s ${args.milestone} is older than the undo window`,
        'That was reported too long ago to undo. Ask your dispatcher to correct it.',
      );
    }

    const [load] = await tx.db
      .select({ reference: loads.reference })
      .from(loads)
      .where(eq(loads.id, args.loadId));
    if (!load) throw new Error('load for stop checkin undo is gone');

    const [updated] = await tx.db
      .update(loadStops)
      .set({
        [column]: null,
        ...(args.milestone === 'arrived' ? { arrivalSource: null } : {}),
        updatedAt: new Date(),
      })
      .where(eq(loadStops.id, stop.id))
      .returning();
    if (!updated) throw new Error('stop checkin undo returned nothing');

    await recordEvent(tx, 'load_stop.checkin_undone', {
      subjectId: args.loadId,
      payload: {
        reference: load.reference,
        stopSeq: stop.seq,
        stopType: stop.type,
        city: stop.city,
        state: stop.state,
        milestone: args.milestone,
      },
    });

    return { stop: updated };
  });
}

export async function undoStopCheckin(
  db: Database,
  args: { token: string; stopId: string; milestone: StopMilestone; correlationId: string },
): Promise<{ stop: TrackedStop }> {
  const found = await findCheckinLink(db, args.token);

  const s: Scope = {
    ctx: {
      orgId: found.orgId,
      actor: { type: 'integration', provider: 'driver_checkin_link' },
      correlationId: args.correlationId,
    },
    db,
  };

  return applyUndoStopCheckin(s, { loadId: found.loadId, stopId: args.stopId, milestone: args.milestone });
}

/** Same undo, for a driver acting through their own signed-in account — see `recordStopCheckinAsDriver`'s own note. */
export async function undoStopCheckinAsDriver(
  s: Scope,
  args: { loadId: string; stopId: string; milestone: StopMilestone },
): Promise<{ stop: TrackedStop }> {
  return applyUndoStopCheckin(s, args);
}

/**
 * A driver's position ping.
 *
 * Telemetry, not an event — see `schema/track.ts`'s module note — so this
 * writes `truck_positions` and syncs `trucks.current*` without touching
 * `event_log`. No `Scope` needed for the same reason: nothing here produces
 * an auditable action, only a fact about where the truck was.
 */
export type PositionSource = 'driver_app' | 'eld' | 'manual';

/**
 * One write, two destinations — the module note's whole reason
 * `truck_positions` exists as a table separate from `trucks.current*`.
 * Shared by every source that reports a position: the driver check-in link
 * calls this with `'driver_app'`, and 2b's Motive adapter
 * (`integrations/motive-sync.ts`) calls it with `'eld'` — same sink, same
 * guarantee, no source-specific write path to keep in sync by hand.
 */
export async function recordTruckPosition(
  db: Database,
  args: {
    orgId: string;
    truckId: string;
    lat: number;
    lng: number;
    recordedAt: Date;
    source: PositionSource;
    raw?: unknown;
    /**
     * Reverse-geocoded city/state for this ping, resolved by the caller
     * (this file does not call HERE — see `routes/track.ts`, which does the
     * lookup before calling this). Omit entirely, rather than passing
     * `null`, when no lookup was attempted (not configured, or the call
     * failed) — the truck's last known city/state stays whatever it was
     * rather than getting blanked out by one failed reverse-geocode call.
     */
    city?: string | null;
    state?: string | null;
  },
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.insert(truckPositions).values({
      orgId: args.orgId,
      truckId: args.truckId,
      lat: args.lat,
      lng: args.lng,
      recordedAt: args.recordedAt,
      source: args.source,
      raw: args.raw ?? null,
    });

    await tx
      .update(trucks)
      .set({
        currentLat: args.lat,
        currentLng: args.lng,
        positionAt: args.recordedAt,
        positionSource: args.source,
        updatedAt: new Date(),
        // `'city' in args`, not `args.city !== undefined` — a caller that
        // resolved a lookup to genuinely nothing (rural coordinates HERE
        // can't name) still needs to clear a stale city, and that intent
        // has to be distinguishable from "didn't try."
        ...('city' in args ? { currentCity: args.city ?? null } : {}),
        ...('state' in args ? { currentState: args.state ?? null } : {}),
      })
      .where(eq(trucks.id, args.truckId));
  });
}

export async function recordCheckinPosition(
  db: Database,
  args: {
    token: string;
    lat: number;
    lng: number;
    recordedAt?: string | undefined;
    /** See `recordTruckPosition`'s own doc on this pair — omit both when no reverse-geocode lookup was attempted. */
    city?: string | null;
    state?: string | null;
  },
): Promise<void> {
  const found = await findCheckinLink(db, args.token);

  const [load] = await db
    .select({ truckId: loads.truckId })
    .from(loads)
    .where(eq(loads.id, found.loadId));

  if (!load?.truckId) {
    throw new TrackError(
      'no_truck',
      `load ${found.loadId} has no truck assigned`,
      'This load has no truck assigned yet, so there is nowhere to record a position.',
    );
  }

  await recordTruckPosition(db, {
    orgId: found.orgId,
    truckId: load.truckId,
    lat: args.lat,
    lng: args.lng,
    recordedAt: args.recordedAt ? new Date(args.recordedAt) : new Date(),
    source: 'driver_app',
    ...('city' in args ? { city: args.city } : {}),
    ...('state' in args ? { state: args.state } : {}),
  });
}

// ---------------------------------------------------------------------------
// Broker visibility links
// ---------------------------------------------------------------------------

export type VisibilityLink = Omit<typeof loadVisibilityLinks.$inferSelect, 'tokenHash'>;

export interface VisibilityLinkResult {
  link: VisibilityLink;
  token: string;
}

export async function issueVisibilityLink(
  s: Scope,
  loadId: string,
): Promise<VisibilityLinkResult> {
  return withTransaction(s, async (tx) => {
    const [load] = await tx.db
      .select({ id: loads.id, reference: loads.reference })
      .from(loads)
      .where(and(eq(loads.id, loadId), eq(loads.orgId, tx.ctx.orgId)));

    if (!load) {
      throw new TrackError('not_found', `load ${loadId} not found`, 'That load no longer exists.');
    }

    await tx.db
      .update(loadVisibilityLinks)
      .set({ revokedAt: new Date() })
      .where(and(eq(loadVisibilityLinks.loadId, loadId), isNull(loadVisibilityLinks.revokedAt)));

    const token = randomBytes(32).toString('base64url');

    const [row] = await tx.db
      .insert(loadVisibilityLinks)
      .values({
        orgId: tx.ctx.orgId,
        loadId,
        createdByUserId: tx.ctx.actor.type === 'user' ? tx.ctx.actor.id : null,
        tokenHash: hashToken(token),
      })
      .returning();

    if (!row) throw new Error('visibility link insert returned nothing');

    await recordEvent(tx, 'track.visibility_link_issued', {
      subjectId: loadId,
      payload: { reference: load.reference },
    });

    const { tokenHash: _hash, ...link } = row;
    return { link, token };
  });
}

export async function revokeVisibilityLink(s: Scope, loadId: string): Promise<void> {
  await withTransaction(s, async (tx) => {
    const [load] = await tx.db
      .select({ reference: loads.reference })
      .from(loads)
      .where(and(eq(loads.id, loadId), eq(loads.orgId, tx.ctx.orgId)));
    if (!load) {
      throw new TrackError('not_found', `load ${loadId} not found`, 'That load no longer exists.');
    }

    const rows = await tx.db
      .update(loadVisibilityLinks)
      .set({ revokedAt: new Date() })
      .where(and(eq(loadVisibilityLinks.loadId, loadId), isNull(loadVisibilityLinks.revokedAt)))
      .returning({ id: loadVisibilityLinks.id });
    if (rows.length === 0) return;

    await recordEvent(tx, 'track.visibility_link_revoked', {
      subjectId: loadId,
      payload: { reference: load.reference },
    });
  });
}

/**
 * Free time before detention accrues, when a broker has no override of their
 * own. Two hours is the near-universal industry rule of thumb, not a figure
 * this plan researched — see `schema/brokers.ts`'s note on
 * `detentionFreeMinutes`.
 */
export const DEFAULT_DETENTION_FREE_MINUTES = 120;

export interface TrackingStop {
  seq: number;
  type: string;
  city: string;
  state: string;
  facilityName: string | null;
  windowStart: Date | null;
  windowEnd: Date | null;
  arrivedAt: Date | null;
  loadingStartedAt: Date | null;
  loadingEndedAt: Date | null;
  departedAt: Date | null;
  /**
   * Minutes over the broker's free time, or null if the truck has not
   * arrived yet. Computed against `departedAt`, or against now while
   * `stillOnSite` — a stop already departed still shows what it cost, which
   * is the evidence a detention dispute actually needs.
   */
  detentionMinutes: number | null;
  stillOnSite: boolean;
}

export interface TrackingEta {
  stopSeq: number;
  milesRemaining: number;
  arrivalAt: Date;
}

export interface TrackingView {
  orgName: string;
  loadReference: number;
  status: string;
  equipment: string;
  truck: {
    label: string | null;
    currentCity: string | null;
    currentState: string | null;
    positionAt: Date | null;
  } | null;
  stops: TrackingStop[];
  /**
   * Screening-grade, not invoicing-grade — see `geo.ts`'s module note. Null
   * whenever there is nothing left to estimate against: no truck position,
   * no next stop with coordinates, or nothing left to arrive at.
   */
  eta: TrackingEta | null;
}

/**
 * What a dispatcher sees inside the app — everything a broker sees, plus the
 * truck's precise coordinates. The broker view deliberately narrows to
 * city/state only (see `previewTracking`); that boundary exists for an
 * unauthenticated link handed to an outside party, and does not apply to a
 * carrier's own team looking at their own truck.
 */
export interface InternalTrackingView extends TrackingView {
  truck: (TrackingView['truck'] & { currentLat: number | null; currentLng: number | null }) | null;
}

/**
 * The query both `previewTracking` (a broker, via a visibility-link token)
 * and `getLoadTracking` (a dispatcher, via their session) run — org-scoped
 * either way, just arriving at the `orgId` differently. Kept here so
 * detention math and the ETA estimate have exactly one implementation.
 */
async function trackingViewForLoad(
  db: Database,
  orgId: string,
  loadId: string,
): Promise<InternalTrackingView> {
  const [load] = await db
    .select({
      reference: loads.reference,
      status: loads.status,
      equipment: loads.equipment,
      orgName: orgs.name,
      truckLabel: trucks.label,
      currentCity: trucks.currentCity,
      currentState: trucks.currentState,
      currentLat: trucks.currentLat,
      currentLng: trucks.currentLng,
      positionAt: trucks.positionAt,
      detentionFreeMinutes: brokers.detentionFreeMinutes,
    })
    .from(loads)
    .innerJoin(orgs, eq(orgs.id, loads.orgId))
    .leftJoin(trucks, eq(trucks.id, loads.truckId))
    .leftJoin(brokers, eq(brokers.id, loads.brokerId))
    .where(and(eq(loads.id, loadId), eq(loads.orgId, orgId)));

  if (!load) throw new TrackError('not_found', 'load gone', 'That load no longer exists.');

  const stopRows = await db
    .select({
      seq: loadStops.seq,
      type: loadStops.type,
      city: loadStops.city,
      state: loadStops.state,
      facilityName: loadStops.facilityName,
      lat: loadStops.lat,
      lng: loadStops.lng,
      windowStart: loadStops.windowStart,
      windowEnd: loadStops.windowEnd,
      arrivedAt: loadStops.arrivedAt,
      loadingStartedAt: loadStops.loadingStartedAt,
      loadingEndedAt: loadStops.loadingEndedAt,
      departedAt: loadStops.departedAt,
    })
    .from(loadStops)
    .where(eq(loadStops.loadId, loadId))
    .orderBy(loadStops.seq);

  const freeMinutes = load.detentionFreeMinutes ?? DEFAULT_DETENTION_FREE_MINUTES;
  const now = Date.now();

  const stops: TrackingStop[] = stopRows.map((stop) => {
    let detentionMinutes: number | null = null;
    const stillOnSite = stop.arrivedAt !== null && stop.departedAt === null;

    if (stop.arrivedAt) {
      const end = stop.departedAt ?? new Date(now);
      const dwellMinutes = Math.round((end.getTime() - stop.arrivedAt.getTime()) / 60_000);
      detentionMinutes = Math.max(0, dwellMinutes - freeMinutes);
    }

    return {
      seq: stop.seq,
      type: stop.type,
      city: stop.city,
      state: stop.state,
      facilityName: stop.facilityName,
      windowStart: stop.windowStart,
      windowEnd: stop.windowEnd,
      arrivedAt: stop.arrivedAt,
      loadingStartedAt: stop.loadingStartedAt,
      loadingEndedAt: stop.loadingEndedAt,
      departedAt: stop.departedAt,
      detentionMinutes,
      stillOnSite,
    };
  });

  // The next stop nobody has reached yet, with coordinates to aim at.
  const nextStop = stopRows.find((s) => s.arrivedAt === null && s.lat !== null && s.lng !== null);
  const eta: TrackingEta | null =
    nextStop && load.currentLat !== null && load.currentLng !== null
      ? {
          stopSeq: nextStop.seq,
          ...estimatedArrival(
            { lat: load.currentLat, lng: load.currentLng },
            { lat: nextStop.lat!, lng: nextStop.lng! },
          ),
        }
      : null;

  return {
    orgName: load.orgName,
    loadReference: load.reference,
    status: load.status,
    equipment: load.equipment,
    truck: load.truckLabel
      ? {
          label: load.truckLabel,
          currentCity: load.currentCity,
          currentState: load.currentState,
          currentLat: load.currentLat,
          currentLng: load.currentLng,
          positionAt: load.positionAt,
        }
      : null,
    stops,
    eta,
  };
}

/**
 * What a broker sees. Read-only, unauthenticated. Detention and ETA both
 * answer open questions from plan section 7 — per-broker free time, and the
 * dispatcher core's haversine approximation reused rather than waiting on
 * Phase 3's routing-provider decision.
 */
export async function previewTracking(db: Database, token: string): Promise<TrackingView> {
  const hash = hashToken(token);

  const [row] = await db
    .select({ link: loadVisibilityLinks })
    .from(loadVisibilityLinks)
    .where(eq(loadVisibilityLinks.tokenHash, hash));

  if (!row) {
    throw new TrackError(
      'invalid_token',
      'no visibility link for token',
      'That tracking link is not valid.',
    );
  }

  const stored = Buffer.from(row.link.tokenHash, 'hex');
  const offered = Buffer.from(hash, 'hex');
  if (stored.length !== offered.length || !timingSafeEqual(stored, offered)) {
    throw new TrackError('invalid_token', 'token hash mismatch', 'That tracking link is not valid.');
  }

  if (row.link.revokedAt) {
    throw new TrackError('revoked', 'visibility link revoked', 'This tracking link was withdrawn.');
  }
  if (row.link.expiresAt && row.link.expiresAt.getTime() < Date.now()) {
    throw new TrackError('expired', 'visibility link expired', 'This tracking link has expired.');
  }

  const view = await trackingViewForLoad(db, row.link.orgId, row.link.loadId);

  // Narrowed to the broker-safe shape — precise coordinates never leave this
  // function, only the city/state a broker needs to know roughly where a
  // load is.
  return {
    ...view,
    truck: view.truck
      ? {
          label: view.truck.label,
          currentCity: view.truck.currentCity,
          currentState: view.truck.currentState,
          positionAt: view.truck.positionAt,
        }
      : null,
  };
}

/**
 * What a dispatcher sees inside the app for their own load — same data a
 * broker's tracking link shows, plus the truck's precise coordinates. Not
 * gated on a visibility link ever having been issued: an internal view
 * should not depend on whether the load was ever shared externally.
 */
export async function getLoadTracking(s: Scope, loadId: string): Promise<InternalTrackingView> {
  return trackingViewForLoad(s.db, s.ctx.orgId, loadId);
}

/** The most recent pings for a truck, newest first. For a breadcrumb trail, not the fast "where is it now" read — that stays `trucks.current*`. */
export async function truckPositionHistory(
  s: Scope,
  truckId: string,
  limit = 50,
): Promise<TruckPosition[]> {
  return s.db
    .select()
    .from(truckPositions)
    .where(and(eq(truckPositions.orgId, s.ctx.orgId), eq(truckPositions.truckId, truckId)))
    .orderBy(desc(truckPositions.recordedAt))
    .limit(Math.min(limit, 200));
}

// ---------------------------------------------------------------------------
// Exception alerts
// ---------------------------------------------------------------------------
//
// "Automatic status updates, escalating to a human on exceptions" — Track's
// own promise, PHASE_2_PLAN.md section 4's fifth line item. Runs with no
// tenant, a sweep across every org, same shape `expireStaleInvitations`
// already has for housekeeping — this is a scheduled job's work, not a
// request's.

export interface ExceptionCandidate {
  orgId: string;
  loadId: string;
  reference: number;
  /** Whichever is most recent of dispatch, a stop checkpoint, or a position ping. */
  lastActivityAt: Date;
  hoursSinceActivity: number;
}

/**
 * Loads sitting in `in_transit` with nothing reported in `thresholdHours`.
 *
 * "Activity" is whichever is most recent of: `dispatchedAt` (the baseline —
 * a load dispatched and then never touched is still caught), a
 * `load_stops` checkpoint, or a `truck_positions` ping. Computed in three
 * queries and joined in memory rather than one query with `GREATEST`
 * across subqueries — a small carrier's `in_transit` count is a handful of
 * rows, and three readable queries beat one query nobody wants to debug at
 * 2am when the alert didn't fire.
 */
export async function findExceptionCandidates(
  db: Database,
  thresholdHours: number,
): Promise<ExceptionCandidate[]> {
  const cutoff = new Date(Date.now() - thresholdHours * 3_600_000);

  const inTransit = await db
    .select({
      orgId: loads.orgId,
      loadId: loads.id,
      reference: loads.reference,
      truckId: loads.truckId,
      dispatchedAt: loads.dispatchedAt,
    })
    .from(loads)
    .where(and(eq(loads.status, 'in_transit'), isNull(loads.deletedAt)));

  if (inTransit.length === 0) return [];

  const loadIds = inTransit.map((l) => l.loadId);
  const truckIds = [...new Set(inTransit.map((l) => l.truckId).filter((id): id is string => id !== null))];

  const stopRows = await db
    .select({
      loadId: loadStops.loadId,
      arrivedAt: loadStops.arrivedAt,
      loadingStartedAt: loadStops.loadingStartedAt,
      loadingEndedAt: loadStops.loadingEndedAt,
      departedAt: loadStops.departedAt,
    })
    .from(loadStops)
    .where(inArray(loadStops.loadId, loadIds));

  const latestStopByLoad = new Map<string, Date>();
  for (const row of stopRows) {
    for (const t of [row.arrivedAt, row.loadingStartedAt, row.loadingEndedAt, row.departedAt]) {
      if (!t) continue;
      const current = latestStopByLoad.get(row.loadId);
      if (!current || t > current) latestStopByLoad.set(row.loadId, t);
    }
  }

  const latestPositionByTruck = new Map<string, Date>();
  if (truckIds.length > 0) {
    const positionRows = await db
      .select({ truckId: truckPositions.truckId, recordedAt: truckPositions.recordedAt })
      .from(truckPositions)
      .where(inArray(truckPositions.truckId, truckIds))
      .orderBy(desc(truckPositions.recordedAt));
    // Ordered newest first, so the first row seen per truck is its latest.
    for (const row of positionRows) {
      if (!latestPositionByTruck.has(row.truckId)) latestPositionByTruck.set(row.truckId, row.recordedAt);
    }
  }

  const candidates: ExceptionCandidate[] = [];
  for (const load of inTransit) {
    const times = [
      load.dispatchedAt,
      latestStopByLoad.get(load.loadId) ?? null,
      load.truckId ? (latestPositionByTruck.get(load.truckId) ?? null) : null,
    ].filter((t): t is Date => t !== null);

    // No dispatchedAt and nothing reported: `createLoad` and
    // `updateLoadStatus` both stamp `dispatchedAt` on the way to
    // `in_transit`, so this should not happen — but the scan should not
    // throw over a data bug it did not cause. Skipping, not alerting,
    // because there is no baseline to measure "quiet" against.
    if (times.length === 0) continue;

    const lastActivityAt = times.reduce((latest, t) => (t > latest ? t : latest));
    if (lastActivityAt > cutoff) continue;

    candidates.push({
      orgId: load.orgId,
      loadId: load.loadId,
      reference: load.reference,
      lastActivityAt,
      hoursSinceActivity: Math.floor((Date.now() - lastActivityAt.getTime()) / 3_600_000),
    });
  }

  return candidates;
}

/**
 * Fire `track.exception_alerted` for one candidate — unless it already was,
 * since the activity that made it a candidate.
 *
 * That "since" is the whole dedup rule: the scan runs every few minutes, and
 * without it a load stuck at four hours quiet would raise a new alert every
 * pass. Checking for a prior alert *after* `lastActivityAt` means a load
 * that goes quiet, gets alerted, then reports in and goes quiet again gets a
 * second alert — the silence resets, so the escalation does too. A load
 * that never reports again gets exactly one.
 */
export async function raiseExceptionAlert(
  db: Database,
  candidate: ExceptionCandidate,
): Promise<boolean> {
  const s: Scope = {
    ctx: {
      orgId: candidate.orgId,
      actor: { type: 'system', name: 'exception-scan' },
      correlationId: randomUUID(),
    },
    db,
  };

  return withTransaction(s, async (tx) => {
    const [already] = await tx.db
      .select({ seq: eventLog.seq })
      .from(eventLog)
      .where(
        and(
          eq(eventLog.orgId, candidate.orgId),
          eq(eventLog.subjectId, candidate.loadId),
          eq(eventLog.verb, 'track.exception_alerted'),
          gt(eventLog.occurredAt, candidate.lastActivityAt),
        ),
      )
      .limit(1);
    if (already) return false;

    await recordEvent(tx, 'track.exception_alerted', {
      subjectId: candidate.loadId,
      payload: { reference: candidate.reference, hoursSinceActivity: candidate.hoursSinceActivity },
    });
    return true;
  });
}

// ---------------------------------------------------------------------------
// Detention alerts
// ---------------------------------------------------------------------------
//
// A different sweep from the one above, deliberately — same reasoning
// `verify/recheck-loop.ts`'s own module note gives for not sharing code with
// `exceptions/scan-loop.ts`: the unit of work differs (a per-stop dwell-time
// check here, an activity-staleness check there) enough that one abstraction
// would serve neither well. "The moment detention crosses free time" is a
// tighter promise than "quiet for N hours" — this fires once per stop, not
// on a fixed threshold everyone shares.

export interface DetentionCandidate {
  orgId: string;
  loadId: string;
  reference: number;
  stopId: string;
  stopSeq: number;
  city: string;
  state: string;
  arrivedAt: Date;
  detentionMinutes: number;
}

/**
 * Stops currently accruing detention past free time, across every org.
 *
 * "Currently on site" is `arrivedAt` set and `departedAt` still null — the
 * same `stillOnSite` definition `previewTracking` already uses, so a
 * dispatcher's alert and a broker's tracking page never disagree about
 * whether a truck is still there. Cancelled and already-delivered loads are
 * excluded: nobody needs to hear that a closed load's last stop, months ago,
 * ran over its free time. So are carriers without an active subscription:
 * they can't get past the paywall to act on an alert, and a trial account
 * someone set up and abandoned shouldn't start emailing its members.
 */
export async function findDetentionCandidates(
  db: Database,
  /** One carrier only, for Quinn's nudges. The alert loop passes nothing. */
  only?: { orgId: string },
): Promise<DetentionCandidate[]> {
  const rows = await db
    .select({
      orgId: loads.orgId,
      loadId: loads.id,
      reference: loads.reference,
      stopId: loadStops.id,
      stopSeq: loadStops.seq,
      city: loadStops.city,
      state: loadStops.state,
      arrivedAt: loadStops.arrivedAt,
      detentionFreeMinutes: brokers.detentionFreeMinutes,
    })
    .from(loadStops)
    .innerJoin(loads, eq(loadStops.loadId, loads.id))
    .innerJoin(orgs, eq(orgs.id, loads.orgId))
    .leftJoin(brokers, eq(brokers.id, loads.brokerId))
    .where(
      and(
        eq(orgs.status, 'active'),
        only ? eq(loads.orgId, only.orgId) : undefined,
        isNotNull(loadStops.arrivedAt),
        isNull(loadStops.departedAt),
        isNull(loads.deletedAt),
        sql`${loads.status} not in ('cancelled', 'delivered', 'invoiced', 'paid')`,
      ),
    );

  const now = Date.now();
  const candidates: DetentionCandidate[] = [];
  for (const row of rows) {
    const freeMinutes = row.detentionFreeMinutes ?? DEFAULT_DETENTION_FREE_MINUTES;
    const dwellMinutes = Math.round((now - row.arrivedAt!.getTime()) / 60_000);
    const detentionMinutes = dwellMinutes - freeMinutes;
    if (detentionMinutes <= 0) continue;

    candidates.push({
      orgId: row.orgId,
      loadId: row.loadId,
      reference: row.reference,
      stopId: row.stopId,
      stopSeq: row.stopSeq,
      city: row.city,
      state: row.state,
      arrivedAt: row.arrivedAt!,
      detentionMinutes,
    });
  }
  return candidates;
}

/**
 * Fires `track.detention_alerted` once per stop, not once per sweep.
 *
 * Simpler dedup than `raiseExceptionAlert`'s: a stop's `arrivedAt` cannot
 * change while it is still on site (only `undoStopCheckin` can clear it,
 * which also removes the stop from `findDetentionCandidates`'s results
 * entirely), so "already alerted for this exact stop" is enough — no
 * "since" comparison needed the way a repeatable condition like staleness
 * requires one.
 */
export async function raiseDetentionAlert(db: Database, candidate: DetentionCandidate): Promise<boolean> {
  const s: Scope = {
    ctx: {
      orgId: candidate.orgId,
      actor: { type: 'system', name: 'detention-scan' },
      correlationId: randomUUID(),
    },
    db,
  };

  return withTransaction(s, async (tx) => {
    const [already] = await tx.db
      .select({ seq: eventLog.seq })
      .from(eventLog)
      .where(
        and(
          eq(eventLog.orgId, candidate.orgId),
          eq(eventLog.subjectId, candidate.loadId),
          eq(eventLog.verb, 'track.detention_alerted'),
          sql`${eventLog.data}->>'stopId' = ${candidate.stopId}`,
        ),
      )
      .limit(1);
    if (already) return false;

    await recordEvent(tx, 'track.detention_alerted', {
      subjectId: candidate.loadId,
      payload: {
        reference: candidate.reference,
        stopId: candidate.stopId,
        stopSeq: candidate.stopSeq,
        city: candidate.city,
        state: candidate.state,
        detentionMinutes: candidate.detentionMinutes,
      },
    });
    return true;
  });
}
