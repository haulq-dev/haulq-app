/**
 * Shared helpers for read skills: turn repository rows into the small, plain
 * objects the model reads, and resolve the names people actually use (load
 * 1042, "Prairie Freight") into ids.
 *
 * Resolution goes through existing repository functions (`getLoad`,
 * `listLoads`' search, `getBroker`), so it is tenant-scoped the same way they are.
 */

import { getBroker, getLoad, listLoads, type Broker, type LoadWithStops, type Scope } from '@haulq/db';
import { z } from 'zod';
import { SkillError } from './types.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Minor units to dollars, 2 decimals. Null stays null. */
export function dollars(cents: number | null | undefined): number | null {
  return cents === null || cents === undefined ? null : Math.round(cents) / 100;
}

export function iso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

/** The `days` input every windowed skill takes. */
export const daysInput = z
  .number()
  .int()
  .min(1)
  .max(730)
  .nullable()
  .describe('How many days back to look, 1-730. Null for the default of 90.');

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
