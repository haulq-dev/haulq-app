import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cardFor } from './cards.ts';

describe('quinn answer cards', () => {
  it('money owed: still-owed stats after partial payments, billed totals by how late', () => {
    const card = cardFor('receivables_aging', {
      buckets: [
        { bucket: 'current', count: 9, invoiceTotalUsd: 5025 },
        { bucket: 'past_1_30', count: 3, invoiceTotalUsd: 1900 },
        { bucket: 'past_31_60', count: 1, invoiceTotalUsd: 350 },
        { bucket: 'past_61_90', count: 0, invoiceTotalUsd: 0 },
        { bucket: 'past_over_90', count: 0, invoiceTotalUsd: 0 },
      ],
      sentUnpaidInvoices: 13,
      invoiceTotalsUsd: 7275,
      partialPaymentsReceivedUsd: 225,
      partiallyPaidInvoices: 1,
      stillOwedUsd: 7050,
      pastDue: { invoices: 4, invoiceTotalUsd: 2250, stillOwedUsd: 2025 },
      notYetDue: { invoices: 9, invoiceTotalUsd: 5025, stillOwedUsd: 5025 },
    })!;
    assert.deepEqual(
      card.stats.map((s) => [s.label, s.value, s.note, s.tone]),
      [
        ['Past due', 2025, '4 invoices', 'bad'],
        ['Not yet due', 5025, '9 invoices', undefined],
        ['Total still owed', 7050, '13 invoices', undefined],
      ],
    );
    assert.deepEqual(
      card.bars!.rows.map((r) => [r.label, r.value, r.tone]),
      [
        ['Not yet due', 5025, undefined],
        ['1–30 days late', 1900, 'bad'],
        ['31–60 days late', 350, 'bad'],
        ['61–90 days late', 0, undefined],
        ['Over 90 days late', 0, undefined],
      ],
    );
  });

  it('revenue by broker: bars ranked by revenue per total mile, missing rates last', () => {
    const card = cardFor('revenue_by', {
      groupedBy: 'broker',
      period: 'November 2026',
      rows: [
        { label: 'Bluestem', loadCount: 4, revenueUsd: 2000, totalMiles: 889, revenuePerTotalMileUsd: 2.25, basis: 'expected' },
        { label: 'No miles', loadCount: 1, revenueUsd: 300, totalMiles: 0, revenuePerTotalMileUsd: null, basis: 'actual' },
        { label: 'Heartland', loadCount: 3, revenueUsd: 1375, totalMiles: 790, revenuePerTotalMileUsd: 1.74, basis: 'mixed' },
      ],
    })!;
    assert.equal(card.title, 'Revenue by broker');
    assert.equal(card.subtitle, 'November 2026');
    assert.deepEqual(card.bars!.rows.map((r) => r.label), ['Bluestem', 'Heartland', 'No miles']);
    assert.equal(card.bars!.rows[1]!.note, '$1,375.00 · 3 loads');
    assert.deepEqual(card.stats.map((s) => s.value), [3675, 8]);
  });

  it('revenue with no rows has no card', () => {
    assert.equal(cardFor('revenue_by', { groupedBy: 'lane', period: 'x', rows: [] }), null);
  });

  it('period summary: per-mile below cost is flagged', () => {
    const card = cardFor('insights_summary', {
      period: 'last 7 days',
      loadCount: 2,
      revenueUsd: 825,
      loadedMiles: 360,
      deadheadMiles: 105,
      revenuePerTotalMileUsd: 1.5,
      costPerMileUsd: 1.68,
      deadheadShare: 0.226,
    })!;
    const perMile = card.stats.find((s) => s.label === 'Per total mile')!;
    assert.equal(perMile.tone, 'bad');
    assert.equal(perMile.note, 'cost $1.68/mi');
    assert.equal(card.stats.find((s) => s.label === 'Total miles')!.value, 465);
    assert.equal(card.stats.find((s) => s.label === 'Deadhead share')!.value, 22.6);
  });

  it('payment speed card, and no card for skills without one or bad output', () => {
    const card = cardFor('payment_performance', { period: 'x', paidInvoiceCount: 20, avgDaysToPayment: 24.5, paidLateCount: 3, lateRate: 0.15 })!;
    assert.deepEqual(card.stats.map((s) => s.value), [24.5, 20, 3]);
    assert.equal(card.stats[2]!.note, '15% of paid');
    assert.equal(cardFor('list_loads', { loads: [] }), null);
    assert.equal(cardFor('receivables_aging', null), null);
  });
});
