/** Periods and local times. No database. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { iso, resolvePeriod, withTimeZone } from './shape.ts';

const CHI = 'America/Chicago';

describe('quinn skill windows', () => {
  it('reads "last_N_days"', async () => {
    assert.deepEqual(resolvePeriod('last_90_days'), { days: 90, label: 'the last 90 days' });
    assert.throws(() => resolvePeriod('last_0_days'));
  });

  it('turns "last_month" into the previous calendar month at local midnight', async () => {
    const now = new Date('2026-12-11T15:00:00Z');
    const p = await withTimeZone(CHI, async () => resolvePeriod('last_month', now));
    assert.equal(p.label, 'November 2026');
    assert.equal(p.from!.toISOString(), '2026-11-01T05:00:00.000Z'); // CDT ended Nov 1 at 2am, so midnight is -05:00
    assert.equal(p.to!.toISOString(), '2026-12-01T06:00:00.000Z');
  });

  it('cuts "this_month" at now, and reads YYYY-MM across a year', async () => {
    const now = new Date('2026-01-10T12:00:00Z');
    const p = await withTimeZone(CHI, async () => resolvePeriod('this_month', now));
    assert.equal(p.label, 'January 2026 so far');
    assert.equal(p.to, now);
    const last = await withTimeZone(CHI, async () => resolvePeriod('last_month', now));
    assert.equal(last.label, 'December 2025');
    const named = await withTimeZone(CHI, async () => resolvePeriod('2025-07', now));
    assert.equal(named.from!.toISOString(), '2025-07-01T05:00:00.000Z');
    assert.throws(() => resolvePeriod('2026-13', now));
    assert.throws(() => resolvePeriod('next week', now));
  });

  it('shows times in the caller\'s zone', async () => {
    const d = new Date('2026-12-11T14:41:00Z');
    assert.equal(await withTimeZone(CHI, async () => iso(d)), '2026-12-11 08:41 CST');
    assert.equal(await withTimeZone('America/New_York', async () => iso(d)), '2026-12-11 09:41 EST');
  });
});
