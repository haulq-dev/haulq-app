/**
 * Answer cards: the dashboard panel drawn above Quinn's written answer.
 *
 * Built in code from a reporting skill's own output, never from the model's
 * text, so every figure on a card is the database's. Quinn's words explain
 * what the figures mean; the card shows them. Streamed as the `card` event
 * (events.ts) and rebuilt the same way when a conversation is reopened.
 *
 * One generic shape so the web and, later, the iPhone app need one renderer:
 * a few headline stats, then optionally one ranked list of bars.
 */

export type CardUnit = 'usd' | 'usd_per_mile' | 'count' | 'miles' | 'percent' | 'days';

export interface CardStat {
  label: string;
  value: number | null;
  unit: CardUnit;
  /** Short context under the figure: "4 invoices". */
  note?: string;
  /** 'bad' draws the figure as a warning. */
  tone?: 'bad' | 'good';
}

export interface CardBar {
  label: string;
  value: number | null;
  note?: string;
  tone?: 'bad' | 'good';
}

export interface QuinnCard {
  /** The skill it came from. One card per skill per answer; the last call wins. */
  source: string;
  title: string;
  /** The period or scope, as the skill labelled it. */
  subtitle?: string;
  stats: CardStat[];
  bars?: { title: string; unit: CardUnit; rows: CardBar[] };
}

const MAX_BARS = 8;

type Output = Record<string, unknown>;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const periodSubtitle = (o: Output): { subtitle?: string } => {
  const p = str(o['period']);
  return p ? { subtitle: p } : {};
};
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

const BUCKET_LABELS: Record<string, string> = {
  current: 'Not yet due',
  past_1_30: '1–30 days late',
  past_31_60: '31–60 days late',
  past_61_90: '61–90 days late',
  past_over_90: 'Over 90 days late',
};

const BUILDERS: Record<string, (o: Output) => QuinnCard | null> = {
  receivables_aging(o) {
    const pastDue = (o['pastDue'] ?? {}) as Output;
    const notYetDue = (o['notYetDue'] ?? {}) as Output;
    const pastOwed = num(pastDue['stillOwedUsd']);
    const pastN = num(pastDue['invoices']) ?? 0;
    const buckets = Array.isArray(o['buckets']) ? (o['buckets'] as Output[]) : [];
    return {
      source: 'receivables_aging',
      title: 'Money owed to you',
      subtitle: 'Sent invoices not yet paid in full',
      stats: [
        { label: 'Past due', value: pastOwed, unit: 'usd', note: plural(pastN, 'invoice'), ...(pastOwed ? { tone: 'bad' as const } : {}) },
        { label: 'Not yet due', value: num(notYetDue['stillOwedUsd']), unit: 'usd', note: plural(num(notYetDue['invoices']) ?? 0, 'invoice') },
        { label: 'Total still owed', value: num(o['stillOwedUsd']), unit: 'usd', note: plural(num(o['sentUnpaidInvoices']) ?? 0, 'invoice') },
      ],
      bars: {
        // Bucket figures are invoice totals; the stats above are after partial payments.
        title: 'Invoice totals by how late',
        unit: 'usd',
        rows: buckets.map((b) => {
          const bucket = str(b['bucket']) ?? '';
          const value = num(b['invoiceTotalUsd']);
          return {
            label: BUCKET_LABELS[bucket] ?? bucket,
            value,
            note: plural(num(b['count']) ?? 0, 'invoice'),
            ...(bucket !== 'current' && value ? { tone: 'bad' as const } : {}),
          };
        }),
      },
    };
  },

  revenue_by(o) {
    const by = str(o['groupedBy']) ?? 'broker';
    const rows = Array.isArray(o['rows']) ? (o['rows'] as Output[]) : [];
    if (rows.length === 0) return null;
    const sorted = [...rows].sort(
      (a, b) => (num(b['revenuePerTotalMileUsd']) ?? -Infinity) - (num(a['revenuePerTotalMileUsd']) ?? -Infinity),
    );
    const revenue = rows.reduce((sum, r) => sum + (num(r['revenueUsd']) ?? 0), 0);
    const loads = rows.reduce((sum, r) => sum + (num(r['loadCount']) ?? 0), 0);
    return {
      source: 'revenue_by',
      title: `Revenue by ${by}`,
      ...periodSubtitle(o),
      stats: [
        { label: 'Revenue', value: Math.round(revenue * 100) / 100, unit: 'usd', note: `${plural(rows.length, by)} shown` },
        { label: 'Loads', value: loads, unit: 'count' },
      ],
      bars: {
        title: 'Revenue per total mile, deadhead included',
        unit: 'usd_per_mile',
        rows: sorted.slice(0, MAX_BARS).map((r) => ({
          label: str(r['label']) ?? '—',
          value: num(r['revenuePerTotalMileUsd']),
          note: `${usd(num(r['revenueUsd']))} · ${plural(num(r['loadCount']) ?? 0, 'load')}`,
        })),
      },
    };
  },

  insights_summary(o) {
    const perMile = num(o['revenuePerTotalMileUsd']);
    const cost = num(o['costPerMileUsd']);
    const loaded = num(o['loadedMiles']) ?? 0;
    const deadhead = num(o['deadheadMiles']) ?? 0;
    const share = num(o['deadheadShare']);
    return {
      source: 'insights_summary',
      title: 'How the period went',
      ...periodSubtitle(o),
      stats: [
        { label: 'Revenue', value: num(o['revenueUsd']), unit: 'usd', note: plural(num(o['loadCount']) ?? 0, 'load') },
        {
          label: 'Per total mile',
          value: perMile,
          unit: 'usd_per_mile',
          ...(cost !== null ? { note: `cost ${usd(cost, 'usd_per_mile')}` } : {}),
          ...(perMile !== null && cost !== null ? { tone: perMile < cost ? ('bad' as const) : ('good' as const) } : {}),
        },
        { label: 'Total miles', value: loaded + deadhead, unit: 'miles', note: `${deadhead.toLocaleString('en-US')} deadhead` },
        { label: 'Deadhead share', value: share === null ? null : Math.round(share * 1000) / 10, unit: 'percent' },
      ],
    };
  },

  payment_performance(o) {
    const late = num(o['lateRate']);
    return {
      source: 'payment_performance',
      title: 'How fast you get paid',
      ...periodSubtitle(o),
      stats: [
        { label: 'Average days to pay', value: num(o['avgDaysToPayment']), unit: 'days' },
        { label: 'Invoices paid', value: num(o['paidInvoiceCount']), unit: 'count' },
        {
          label: 'Paid late',
          value: num(o['paidLateCount']),
          unit: 'count',
          ...(late !== null ? { note: `${Math.round(late * 1000) / 10}% of paid` } : {}),
          ...(num(o['paidLateCount']) ? { tone: 'bad' as const } : {}),
        },
      ],
    };
  },
};

/** Money for a bar's note, the same way the web formats it. */
function usd(v: number | null, unit: CardUnit = 'usd'): string {
  if (v === null) return '—';
  const s = `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return unit === 'usd_per_mile' ? `${s}/mi` : s;
}

/** The card for one successful skill call, or null when the skill has none. */
export function cardFor(skill: string, output: unknown): QuinnCard | null {
  const build = BUILDERS[skill];
  if (!build || !output || typeof output !== 'object') return null;
  return build(output as Output);
}
