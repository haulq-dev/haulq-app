/** The "Quinn noticed" card: actions, Dismiss and Not now, and silence when Quinn is off. */
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/api.ts', async () => {
  const actual = await vi.importActual<typeof import('../lib/api.ts')>('../lib/api.ts');
  return { ...actual, request: vi.fn() };
});
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, params, search }: { children: React.ReactNode; to: string; params?: Record<string, string>; search?: Record<string, string> }) => {
    const path = params ? to.replace(/\$(\w+)/g, (_, k: string) => params[k] ?? '') : to;
    return <a href={search ? `${path}?${new URLSearchParams(search)}` : path}>{children}</a>;
  },
}));

import { request } from '../lib/api.ts';
import { answerRequests, renderScreen } from '../test-utils.tsx';
import { useQuinnNudges, type QuinnNudge } from '@haulq/client';
import { QuinnNudges } from './QuinnNudges.tsx';

function Harness() {
  return <QuinnNudges nudges={useQuinnNudges(true)} />;
}

const ITEMS: QuinnNudge[] = [
  { id: 'overdue:1', type: 'overdue', title: '4 invoices are past due, $2,250.00 total.', dollarsAtStake: 2250, action: { kind: 'ask', label: 'Draft reminders', question: 'Draft reminders & send me a list.' } },
  { id: 'uninvoiced:2', type: 'uninvoiced', title: 'Load 1053 has no invoice.', dollarsAtStake: 1100, action: { kind: 'link', label: 'Draft the invoice', to: '/pay', search: { newFor: 'L53' } } },
  { id: 'authority:3', type: 'authority', title: 'Redline changed status.', dollarsAtStake: 900, action: { kind: 'link', label: 'Open the broker check', to: '/loads/$loadId', params: { loadId: 'L59' } } },
];

describe('Quinn noticed', () => {
  it('shows each suggestion with its one-tap action, and no purchase prompt', async () => {
    answerRequests({ '/v1/quinn/nudges': { items: ITEMS } });
    renderScreen(<Harness />);

    expect(await screen.findByRole('heading', { name: 'Quinn noticed' })).toBeInTheDocument();
    const ask = screen.getByRole('link', { name: 'Draft reminders' });
    const url = new URL(ask.getAttribute('href')!, 'http://x');
    expect(url.pathname).toBe('/quinn');
    expect(url.searchParams.get('q')).toBe('Draft reminders & send me a list.');
    expect(screen.getByRole('link', { name: 'Draft the invoice' })).toHaveAttribute('href', '/pay?newFor=L53');
    expect(screen.getByRole('link', { name: 'Open the broker check' })).toHaveAttribute('href', '/loads/L59');
    expect(screen.queryByText(/credit|buy|upgrade|purchase/i)).not.toBeInTheDocument();
  });

  it('posts Dismiss and Not now, then refetches', async () => {
    let items = ITEMS;
    const drop = (id: string) => () => {
      items = items.filter((n) => n.id !== id);
    };
    answerRequests({
      '/v1/quinn/nudges': () => ({ items }),
      '/v1/quinn/nudges/overdue:1/dismiss': drop('overdue:1'),
      '/v1/quinn/nudges/uninvoiced:2/snooze': drop('uninvoiced:2'),
    });
    renderScreen(<Harness />);

    fireEvent.click((await screen.findAllByRole('button', { name: 'Dismiss' }))[0]!);
    await waitFor(() => expect(screen.queryByText(/past due/)).not.toBeInTheDocument());
    fireEvent.click(screen.getAllByRole('button', { name: 'Not now' })[0]!);
    await waitFor(() => expect(screen.queryByText(/has no invoice/)).not.toBeInTheDocument());

    expect(request).toHaveBeenCalledWith('/v1/quinn/nudges/overdue:1/dismiss', { method: 'POST' });
    expect(request).toHaveBeenCalledWith('/v1/quinn/nudges/uninvoiced:2/snooze', { method: 'POST' });
  });

  it('renders nothing when Quinn is off', async () => {
    answerRequests({});
    const { container } = renderScreen(<Harness />);
    await waitFor(() => expect(request).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});
