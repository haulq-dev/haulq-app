/**
 * Shared helpers for read skills: turn repository rows into the small, plain
 * objects the model reads, and resolve the names people actually use (load
 * 1042, "Prairie Freight") into ids.
 *
 * Resolution goes through existing repository functions (`getLoad`,
 * `listLoads`' search, `getBroker`), so it is tenant-scoped the same way they are.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { getBroker, getLoad, listLoads, type Broker, type LoadWithStops, type Scope } from '@haulq/db';
import { z } from 'zod';
import { SkillError } from './types.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Minor units to dollars, 2 decimals. Null stays null. */
export function dollars(cents: number | null | undefined): number | null {
  return cents === null || cents === undefined ? null : Math.round(cents) / 100;
}

// --- time zone -------------------------------------------------------------
//
// Skills report times in the asking user's time zone, so the model never has
// to convert from UTC (it showed "2:41 PM UTC" to a carrier in Wichita).
// `runSkill` sets the zone for the length of one skill call.

const zone = new AsyncLocalStorage<string>();
export const DEFAULT_TIME_ZONE = 'America/Chicago';

export function withTimeZone<T>(timeZone: string, fn: () => Promise<T>): Promise<T> {
  return zone.run(timeZone, fn);
}

function currentZone(): string {
  return zone.getStore() ?? DEFAULT_TIME_ZONE;
}

/** Date-time parts of `d` in `timeZone`. */
function partsIn(d: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return { y: get('year'), m: get('month'), d: get('day'), h: get('hour'), min: get('minute'), tz: get('timeZoneName') };
}

/** Local time as "2026-12-11 08:41 CST", in the caller's time zone. */
export function iso(d: Date | null | undefined): string | null {
  if (!d) return null;
  const p = partsIn(d, currentZone());
  return `${p.y}-${p.m}-${p.d} ${p.h}:${p.min} ${p.tz}`;
}

/** A calendar date with no time ("2026-12-31"), for expiry dates stored as UTC midnight. */
export function isoDate(d: Date | null | undefined): string | null {
  return d ? d.toISOString().slice(0, 10) : null;
}

/** The UTC instant of local midnight on `y-m-1` (month 0-based, may overflow) in `timeZone`. */
function monthStart(y: number, m: number, timeZone: string): Date {
  const guess = new Date(Date.UTC(y, m, 1));
  // Offset of the zone at that moment, from how the zone renders it.
  const p = partsIn(guess, timeZone);
  const asUtc = Date.UTC(Number(p.y), Number(p.m) - 1, Number(p.d), Number(p.h), Number(p.min));
  return new Date(guess.getTime() - (asUtc - guess.getTime()));
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// --- windows -------------------------------------------------------------

/** The `period` input every windowed skill takes. A plain string: strict tools cap nullable fields. */
export const periodInput = z
  .string()
  .describe(
    'The time window. "last_N_days" for the last N days (1-730), e.g. "last_90_days"; ' +
      '"this_month" or "last_month" for a calendar month; or a month as "YYYY-MM", e.g. "2026-11". ' +
      'Use "last_90_days" unless the user names a period. "Last month" means the previous calendar month.',
  );

export interface Period {
  days?: number;
  from?: Date;
  to?: Date;
  /** How to describe the window back to the user, e.g. "November 2026" or "the last 90 days". */
  label: string;
}

/** Turn a `period` input into a repository window, in the caller's time zone. */
export function resolvePeriod(period: string, now = new Date()): Period {
  const p = period.trim().toLowerCase();
  const days = /^last_(\d+)_days?$/.exec(p);
  if (days) {
    const n = Number(days[1]);
    if (n < 1 || n > 730) throw new SkillError('period: days must be 1-730.');
    return { days: n, label: `the last ${n} days` };
  }
  const tz = currentZone();
  const local = partsIn(now, tz);
  let y = Number(local.y);
  let m = Number(local.m) - 1;
  if (p === 'last_month') {
    m -= 1;
  } else if (p !== 'this_month') {
    const ym = /^(\d{4})-(\d{2})$/.exec(p);
    if (!ym || Number(ym[2]) < 1 || Number(ym[2]) > 12) {
      throw new SkillError('period: use "last_N_days", "this_month", "last_month" or "YYYY-MM".');
    }
    y = Number(ym[1]);
    m = Number(ym[2]) - 1;
  }
  const from = monthStart(y, m, tz);
  const end = monthStart(y, m + 1, tz);
  if (from.getTime() > now.getTime()) throw new SkillError(`period: ${period} hasn't started yet.`);
  const to = end.getTime() > now.getTime() ? now : end;
  const first = new Date(Date.UTC(y, m, 1));
  const name = `${MONTHS[first.getUTCMonth()]} ${first.getUTCFullYear()}`;
  return { from, to, label: to === now ? `${name} so far` : name };
}

/** A load the way people name it: its HaulQ reference number (e.g. "1042") or its id. */
export const loadRefInput = z
  .string()
  .min(1)
  .describe('The load: its reference number (e.g. "1042") or its id.');

export async function resolveLoad(s: Scope, ref: string): Promise<LoadWithStops> {
  const trimmed = ref.trim().replace(/^#/, '');
  if (UUID.test(trimmed)) {
    const load = await getLoad(s, trimmed);
    if (load) return load;
  } else if (/^\d+$/.test(trimmed)) {
    const page = await listLoads(s, { search: trimmed, limit: 50 });
    const load = page.items.find((l) => String(l.reference) === trimmed);
    if (load) return load;
  }
  throw new SkillError(`No load "${ref}" in this account.`);
}

/** A broker by id or by name, through the loads that name them. */
export async function resolveBroker(s: Scope, ref: string): Promise<Broker> {
  const trimmed = ref.trim();
  if (UUID.test(trimmed)) {
    const broker = await getBroker(s, trimmed);
    if (broker) return broker;
    throw new SkillError(`No broker with id ${ref} in this account.`);
  }
  const page = await listLoads(s, { search: trimmed, limit: 100 });
  const named = new Map<string, string>();
  for (const l of page.items) if (l.brokerId && l.brokerName) named.set(l.brokerId, l.brokerName);
  const lower = trimmed.toLowerCase();
  const exact = [...named].filter(([, name]) => name.toLowerCase() === lower);
  const partial = [...named].filter(([, name]) => name.toLowerCase().includes(lower));
  const matches = exact.length > 0 ? exact : partial;
  if (matches.length === 0) throw new SkillError(`No broker matching "${ref}" on any load in this account.`);
  if (matches.length > 1) {
    throw new SkillError(`"${ref}" matches several brokers: ${matches.map(([, n]) => n).join(', ')}. Say which one.`);
  }
  const broker = await getBroker(s, matches[0]![0]);
  if (!broker) throw new SkillError(`No broker matching "${ref}" in this account.`);
  return broker;
}

function place(stop: { city: string | null; state: string | null } | undefined): string | null {
  if (!stop) return null;
  return [stop.city, stop.state].filter(Boolean).join(', ') || null;
}

/** One load, as a list row. */
export function compactLoad(l: LoadWithStops) {
  const first = l.stops[0];
  const last = l.stops[l.stops.length - 1];
  return {
    id: l.id,
    reference: l.reference,
    status: l.status,
    broker: l.brokerName,
    brokerLoadNumber: l.brokerLoadNumber,
    origin: place(first),
    destination: place(last),
    pickupWindowStart: iso(first?.windowStart),
    deliveredAt: iso(l.deliveredAt),
    rateUsd: dollars(l.rateAmount),
    actualRevenueUsd: dollars(l.actualRevenueAmount),
    loadedMiles: l.actualLoadedMiles ?? l.expectedLoadedMiles,
    deadheadMiles: l.actualDeadheadMiles ?? l.expectedDeadheadMiles,
    truck: l.truckLabel,
    driver: l.driverName,
  };
}

/** One load, in full. */
export function detailedLoad(l: LoadWithStops) {
  return {
    ...compactLoad(l),
    equipment: l.equipment,
    commodity: l.commodity,
    weightLbs: l.weightLbs,
    hazmat: l.hazmat,
    accessorialsUsd: dollars(l.accessorialsAmount),
    bookedAt: iso(l.bookedAt),
    dispatchedAt: iso(l.dispatchedAt),
    cancelledAt: iso(l.cancelledAt),
    cancelledReason: l.cancelledReason,
    stops: l.stops.map((st) => ({
      seq: st.seq,
      type: st.type,
      facility: st.facilityName,
      place: place(st),
      windowStart: iso(st.windowStart),
      windowEnd: iso(st.windowEnd),
      arrivedAt: iso(st.arrivedAt),
      departedAt: iso(st.departedAt),
    })),
  };
}
