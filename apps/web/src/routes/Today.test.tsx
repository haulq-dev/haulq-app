/**
 * Home: setup until the essentials are in, then Today. And Today only shows
 * a section when there is something in it, to a role that can act on it.
 */
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

const role = { current: 'owner' };

vi.mock('../lib/api.ts', async () => {
  const actual = await vi.importActual<typeof import('../lib/api.ts')>('../lib/api.ts');
  return { ...actual, request: vi.fn() };
});
vi.mock('../components/AuthGate.tsx', () => ({
  useSession: () => ({ userId: 'me', orgId: 'o', orgName: 'Acme' }),
  useOrgs: () => ({
    isLoading: false,
    data: { userId: 'me', items: [{ id: 'o', name: 'Acme', role: role.current, status: 'active', plan: 'fleet' }] },
  }),
}));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, params }: { children: React.ReactNode; to: string; params?: Record<string, string> }) => (
    <a href={params ? to.replace(/\$(\w+)/g, (_, k: string) => params[k] ?? '') : to}>{children}</a>
  ),
}));

import { onOpenQuinnPanel } from '../lib/quinn.ts';
import { answerRequests, renderScreen } from '../test-utils.tsx';
import { HomeScreen } from './Today.tsx';

const step = (id: string, done: boolean, required = true) => ({ id, title: id, done, required, unlocks: '', consequence: null });

const stop = (type: 'pickup' | 'delivery', city: string) => ({ id: city, seq: type === 'pickup' ? 1 : 2, type, city, state: 'TX' });

function world(overrides: Record<string, unknown> = {}) {
  answerRequests({
    '/v1/onboarding': { steps: [step('identity', true), step('driver', false, false)], completedRequired: 1, totalRequired: 1, ready: true, factsReconciled: false },
    '/v1/imports/history-summary': { loadCount: 0 },
    '/v1/load-proposals': { items: [] },
    '/v1/documents/counts': { counts: {}, unattached: 0 },
    '/v1/outbound/messages': { messages: [] },
    '/v1/loads': { items: [] },
    '/v1/insights': { actionQueue: { deliveredNotInvoiced: [], overdueInvoices: [] } },
    ...overrides,
  });
}

describe('home', () => {
  it('is the setup checklist until the essentials are in', async () => {
    world({ '/v1/onboarding': { steps: [step('identity', false)], completedRequired: 0, totalRequired: 1, ready: false, factsReconciled: false } });
    renderScreen(<HomeScreen />);
    expect(await screen.findByRole('heading', { name: 'Setting up' })).toBeInTheDocument();
  });

  it('becomes Today once they are, with the optional steps one link away', async () => {
    world();
    renderScreen(<HomeScreen />);
    expect(await screen.findByRole('heading', { name: 'Today' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '1 optional setup step left' })).toHaveAttribute('href', '/setup');
    expect(await screen.findByText(/Nothing needs you right now/)).toBeInTheDocument();
  });

  it('keeps the checklist for a driver, who has no Today', async () => {
    role.current = 'driver';
    world();
    renderScreen(<HomeScreen />);
    expect(await screen.findByRole('heading', { name: 'Setting up' })).toBeInTheDocument();
    role.current = 'owner';
  });
});

describe('Today', () => {
  it('lists loads missing a truck or driver, delivered loads to invoice, and late invoices, each linked', async () => {
    world({
      '/v1/loads': {
        items: [
          { id: 'L1', reference: 4417, status: 'booked', truckId: null, driverId: null, stops: [stop('pickup', 'Fort Worth'), stop('delivery', 'Dallas')] },
          { id: 'L2', reference: 4418, status: 'dispatched', truckId: 't', driverId: 'd', stops: [] },
        ],
      },
      '/v1/insights': {
        actionQueue: {
          deliveredNotInvoiced: [{ loadId: 'L9', reference: 4412, brokerName: 'Lakeshore', daysSinceDelivered: 3 }],
          overdueInvoices: [{ invoiceId: 'I1', reference: 1088, loadReference: 4398, brokerName: 'Redbud', totalCents: 110_000, owedCents: 40_000, daysOverdue: 36 }],
        },
      },
    });
    renderScreen(<HomeScreen />);

    expect(await screen.findByText('no truck or driver')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Assign' })).toHaveAttribute('href', '/loads/L1');
    // A load with both is not waiting on anyone.
    expect(screen.queryByText('Load 4418')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Invoice it' })).toHaveAttribute('href', '/loads/L9');
    expect(screen.getByText('36 days past due')).toBeInTheDocument();
    // A partial payment came in: the row leads with what is still owed.
    expect(screen.getByText(/\$400\.00 still owed of \$1,100\.00/)).toBeInTheDocument();
    expect(screen.queryByText(/Nothing needs you right now/)).not.toBeInTheDocument();
    // Each card leads with its count and one way through.
    const invoices = screen.getByRole('region', { name: 'Delivered, not invoiced' });
    expect(within(invoices).getByText('1')).toBeInTheDocument();
    expect(within(invoices).getByRole('link', { name: /Create invoices/ })).toHaveAttribute('href', '/insights');
    expect(screen.getByRole('link', { name: /Open receivables/ })).toHaveAttribute('href', '/pay');
  });

  it('does not count a rate confirmation twice: once as a proposal, again as paperwork', async () => {
    world({
      '/v1/load-proposals': {
        items: [{ id: 'P1', documentId: 'D1', filename: 'rc.pdf', receivedAt: '2026-10-05T00:00:00Z', receivedFrom: null, load: { brokerName: 'Gulfline', stops: [] }, gaps: [], matchedLoad: null }],
      },
      '/v1/documents/counts': { counts: {}, unattached: 3 },
    });
    renderScreen(<HomeScreen />);

    expect(await screen.findByText('Gulfline')).toBeInTheDocument();
    expect(screen.getByText(/aren’t on a load yet/).textContent).toContain('2 documents');
  });

  it('shows an accountant the money, not dispatch work', async () => {
    role.current = 'accountant';
    world({
      '/v1/loads': { items: [{ id: 'L1', reference: 4417, status: 'booked', truckId: null, driverId: null, stops: [] }] },
      '/v1/insights': { actionQueue: { deliveredNotInvoiced: [{ loadId: 'L9', reference: 4412, brokerName: null, daysSinceDelivered: 3 }], overdueInvoices: [] } },
    });
    renderScreen(<HomeScreen />);

    expect(await screen.findByRole('link', { name: 'Invoice it' })).toBeInTheDocument();
    expect(screen.queryByText('Loads nobody is running yet')).not.toBeInTheDocument();
    role.current = 'owner';
  });
});

describe('Quinn button in the header', () => {
  const BALANCE = { available: 400, planCredits: 500, refreshesAt: null };
  const NUDGES = [
    { id: 'a', type: 'overdue', title: '4 invoices are past due.', dollarsAtStake: 1, action: { kind: 'ask', label: 'Draft reminders', question: 'Draft reminders.' } },
    { id: 'b', type: 'uninvoiced', title: 'Load 1053 has no invoice.', dollarsAtStake: 1, action: { kind: 'ask', label: 'Draft it', question: 'Draft the invoice.' } },
  ];

  it('opens the Quinn panel and shows how many suggestions there are', async () => {
    world({ '/v1/quinn/balance': BALANCE, '/v1/quinn/nudges': { items: NUDGES } });
    const opened = vi.fn();
    const off = onOpenQuinnPanel(opened);
    renderScreen(<HomeScreen />);

    const button = await screen.findByRole('button', { name: 'Quinn has 2 suggestions' });
    expect(screen.getByTestId('quinn-count')).toHaveTextContent('2');
    await userEvent.setup().click(button);
    expect(opened).toHaveBeenCalledWith('');
    off();
  });

  it('is a plain Ask Quinn button, no badge, when there is nothing to suggest', async () => {
    world({ '/v1/quinn/balance': BALANCE, '/v1/quinn/nudges': { items: [] } });
    renderScreen(<HomeScreen />);
    expect(await screen.findByRole('button', { name: 'Ask Quinn' })).toBeInTheDocument();
    expect(screen.queryByTestId('quinn-count')).not.toBeInTheDocument();
  });

  it('is not there when Quinn is off, or for a role that does not get Quinn', async () => {
    world();
    const { unmount } = renderScreen(<HomeScreen />);
    expect(await screen.findByRole('heading', { name: 'Today' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Quinn/ })).not.toBeInTheDocument();
    unmount();

    role.current = 'driver';
    world({ '/v1/quinn/balance': BALANCE });
    renderScreen(<HomeScreen />);
    expect(await screen.findByRole('heading', { name: 'Setting up' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Quinn/ })).not.toBeInTheDocument();
    role.current = 'owner';
  });
});
