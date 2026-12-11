/**
 * The dashboard panel above a Quinn answer. The figures come from the
 * reporting skill's own output (apps/api/src/quinn/cards.ts), not from the
 * model's text, so this only formats and draws them.
 */

export type CardUnit = 'usd' | 'usd_per_mile' | 'count' | 'miles' | 'percent' | 'days';
type Tone = 'bad' | 'good';

export interface QuinnCardData {
  source: string;
  title: string;
  subtitle?: string;
  stats: Array<{ label: string; value: number | null; unit: CardUnit; note?: string; tone?: Tone }>;
  bars?: { title: string; unit: CardUnit; rows: Array<{ label: string; value: number | null; note?: string; tone?: Tone }> };
}

export function formatCardValue(value: number | null, unit: CardUnit): string {
  if (value === null) return '—';
  switch (unit) {
    case 'usd':
      return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    case 'usd_per_mile':
      return `$${value.toFixed(2)}/mi`;
    case 'percent':
      return `${value}%`;
    case 'days':
      return `${value} ${value === 1 ? 'day' : 'days'}`;
    case 'miles':
      return `${value.toLocaleString('en-US')} mi`;
    default:
      return value.toLocaleString('en-US');
  }
}

const TONE_TEXT: Record<Tone, string> = { bad: 'text-bad', good: 'text-ok' };
const TONE_BAR: Record<Tone, string> = { bad: 'bg-bad', good: 'bg-ok' };

export function QuinnCard({ card }: { card: QuinnCardData }) {
  const bars = card.bars;
  const max = bars ? Math.max(0, ...bars.rows.map((r) => r.value ?? 0)) : 0;
  return (
    <section className="border border-line bg-wash p-4" aria-label={card.title}>
      <header className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="field-label text-ink">{card.title}</h3>
        {card.subtitle && <span className="text-xs text-slate">{card.subtitle}</span>}
      </header>

      {card.stats.length > 0 && (
        <dl className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-3">
          {card.stats.map((s) => (
            <div key={s.label} className="border border-line bg-white px-3 py-2">
              <dt className="text-xs text-slate">{s.label}</dt>
              <dd className={`num text-lg font-semibold ${s.tone ? TONE_TEXT[s.tone] : 'text-ink'}`}>
                {formatCardValue(s.value, s.unit)}
              </dd>
              {s.note && <dd className="text-xs text-mute">{s.note}</dd>}
            </div>
          ))}
        </dl>
      )}

      {bars && bars.rows.length > 0 && (
        <div className="mt-4">
          <p className="mb-2 text-xs text-slate">{bars.title}</p>
          <ul className="space-y-3">
            {bars.rows.map((r) => {
              // A sliver keeps a tiny figure visible; zero or missing draws nothing.
              const width = max > 0 && r.value !== null && r.value > 0 ? Math.max(2, (r.value / max) * 100) : 0;
              // Name and figure on one line, the bar full width under them, so
              // a long broker name isn't cut short on a phone.
              return (
                <li key={r.label} className="text-sm">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="min-w-0 truncate text-ink" title={r.label}>
                      {r.label}
                    </span>
                    <span className="num shrink-0 text-right">
                      {r.note && <span className="mr-2 text-xs text-mute">{r.note}</span>}
                      <span className={`font-semibold ${r.tone ? TONE_TEXT[r.tone] : 'text-ink'}`}>
                        {formatCardValue(r.value, bars.unit)}
                      </span>
                    </span>
                  </div>
                  <div className="mt-1 h-2 bg-line" aria-hidden>
                    <span
                      className={`block h-full ${r.tone ? TONE_BAR[r.tone] : 'bg-brand'}`}
                      style={{ width: `${width}%` }}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
