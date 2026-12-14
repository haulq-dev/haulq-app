import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { formatQuinnValue as formatCardValue, type QuinnCardData } from '@haulq/client';
import { QuinnCard } from './QuinnCard.tsx';

const owed: QuinnCardData = {
  source: 'receivables_aging',
  title: 'Money owed to you',
  subtitle: 'Sent invoices not yet paid in full',
  stats: [
    { label: 'Past due', value: 2025, unit: 'usd', note: '4 invoices', tone: 'bad' },
    { label: 'Not yet due', value: 5025, unit: 'usd', note: '9 invoices' },
  ],
  bars: {
    title: 'Invoice totals by how late',
    unit: 'usd',
    rows: [
      { label: 'Not yet due', value: 5025 },
      { label: '1–30 days late', value: 1900, tone: 'bad' },
      { label: '61–90 days late', value: 0 },
    ],
  },
};

describe('QuinnCard', () => {
  it('shows the headline figures and a bar per row, scaled to the largest', () => {
    const { container } = render(<QuinnCard card={owed} />);
    expect(screen.getByRole('region', { name: 'Money owed to you' })).toBeInTheDocument();
    expect(screen.getByText('$2,025.00')).toHaveClass('text-bad');
    expect(screen.getByText('$5,025.00', { selector: 'dd' })).toBeInTheDocument();
    const fills = [...container.querySelectorAll('li [aria-hidden] > span')] as HTMLElement[];
    expect(fills.map((f) => f.style.width)).toEqual(['100%', `${(1900 / 5025) * 100}%`, '0%']);
  });

  it('formats each unit', () => {
    expect(formatCardValue(1.7351, 'usd_per_mile')).toBe('$1.74/mi');
    expect(formatCardValue(22.6, 'percent')).toBe('22.6%');
    expect(formatCardValue(1, 'days')).toBe('1 day');
    expect(formatCardValue(465, 'miles')).toBe('465 mi');
    expect(formatCardValue(null, 'usd')).toBe('—');
  });
});
