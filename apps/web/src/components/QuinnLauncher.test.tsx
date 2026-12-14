/**
 * The floating Quinn button: opens the side panel, Escape and ✕ close it, and
 * the conversation is still there when it opens again.
 */
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../lib/api.ts', async () => {
  const actual = await vi.importActual<typeof import('../lib/api.ts')>('../lib/api.ts');
  return { ...actual, request: vi.fn(), authedFetch: vi.fn() };
});
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, onClick, className }: { children: React.ReactNode; to: string; onClick?: () => void; className?: string }) => (
    <a href={to} onClick={onClick} className={className}>
      {children}
    </a>
  ),
}));
vi.mock('./AuthGate.tsx', () => ({
  useSession: () => ({ userId: 'me', orgId: 'o', orgName: 'Acme' }),
  useOrgs: () => ({
    data: { userId: 'me', items: [{ id: 'o', name: 'Acme', role: 'owner', status: 'active', plan: 'carrier' }] },
  }),
}));

import { authedFetch, request } from '../lib/api.ts';
import { answerRequests, renderScreen } from '../test-utils.tsx';
import { QuinnLauncher } from './QuinnLauncher.tsx';
import { QUINN_STARTER_QUESTIONS as STARTER_QUESTIONS } from '@haulq/client';

const frame = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

beforeEach(() => {
  localStorage.clear();
  (authedFetch as Mock).mockReset();
  (request as Mock).mockReset();
  answerRequests({
    '/v1/quinn/balance': { available: 400, planCredits: 500, refreshesAt: '2027-01-15T12:00:00.000Z' },
    '/v1/quinn/nudges': { items: [] },
  });
});

const NUDGES = [
  { id: 'overdue:1', type: 'overdue', title: '4 invoices are past due.', dollarsAtStake: 1, action: { kind: 'ask', label: 'Draft reminders', question: 'Draft reminders for me.' } },
  { id: 'authority:3', type: 'authority', title: 'Redline changed status.', dollarsAtStake: 1, action: { kind: 'link', label: 'Open the broker check', to: '/loads/$loadId', params: { loadId: 'L59' } } },
];

describe('QuinnLauncher suggestions', () => {
  beforeEach(() => {
    answerRequests({
      '/v1/quinn/balance': { available: 400, planCredits: 500, refreshesAt: null },
      '/v1/quinn/nudges': { items: NUDGES },
    });
  });

  it('shows attention on the button, and lists the suggestions above the starters', async () => {
    const user = userEvent.setup();
    renderScreen(<QuinnLauncher />);
    const button = await screen.findByRole('button', { name: 'Ask Quinn, 2 suggestions' });
    expect(button.querySelector('[data-quinn-mood="attention"]')).not.toBeNull();

    await user.click(button);
    const panel = screen.getByRole('dialog', { name: 'Ask Quinn' });
    const rows = screen.getByRole('region', { name: 'Quinn noticed' });
    expect(rows).toHaveTextContent('4 invoices are past due.');
    // Listed before the starter questions.
    const starters = screen.getByRole('region', { name: 'Try asking' });
    expect(rows.compareDocumentPosition(starters) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // A question goes in the box, unsent: sending costs credits.
    await user.click(screen.getByRole('button', { name: /4 invoices are past due/ }));
    expect(screen.getByRole('textbox', { name: 'Your question' })).toHaveValue('Draft reminders for me.');
    expect(authedFetch).not.toHaveBeenCalled();

    // A link goes to its screen and the panel steps aside.
    await user.click(screen.getByRole('link', { name: /Redline changed status/ }));
    expect(panel).not.toBeVisible();
  });
});

describe('QuinnLauncher mood', () => {
  it('thinks while an answer streams, shows done when it ends, and is ready again after', async () => {
    const user = userEvent.setup();
    renderScreen(<QuinnLauncher />);
    await user.click(await screen.findByRole('button', { name: 'Ask Quinn' }));
    const panel = screen.getByRole('dialog', { name: 'Ask Quinn' });
    const mood = () => panel.querySelector('header [data-quinn-mood]')!.getAttribute('data-quinn-mood');
    expect(mood()).toBe('ready');
    expect(screen.getByText('Your AI operating assistant')).toBeInTheDocument();

    (authedFetch as Mock).mockResolvedValueOnce(
      new Response(frame('text', { delta: 'Hi.' }) + frame('done', { messageId: 'm1', credits: 1, creditsAvailable: 399 }), { status: 200 }),
    );
    await user.click(screen.getByRole('button', { name: STARTER_QUESTIONS[0] }));
    await screen.findByText('Hi.');
    await waitFor(() => expect(mood()).toBe('done'));
    await waitFor(() => expect(mood()).toBe('ready'), { timeout: 4000 });
  });
});

describe('QuinnLauncher', () => {
  it('opens the panel, closes on Escape, and keeps the conversation', async () => {
    const user = userEvent.setup();
    renderScreen(<QuinnLauncher />);
    expect(screen.queryByRole('dialog', { name: 'Ask Quinn' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Ask Quinn' }));
    const panel = screen.getByRole('dialog', { name: 'Ask Quinn' });
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Your question' })).toHaveFocus());

    const body = frame('text', { delta: 'You are owed $7,050.' }) +
      frame('done', { messageId: 'm1', conversationId: 'c1', stopReason: 'end_turn', credits: 3, creditsAvailable: 397 });
    (authedFetch as Mock).mockResolvedValueOnce(new Response(body, { status: 200 }));
    await user.click(screen.getByRole('button', { name: STARTER_QUESTIONS[0] }));
    expect(await screen.findByText('You are owed $7,050.')).toBeInTheDocument();
    expect(JSON.parse((authedFetch as Mock).mock.calls[0]![1].body as string)).toEqual({
      question: STARTER_QUESTIONS[0],
      conversationId: null,
    });

    await user.keyboard('{Escape}');
    expect(panel).not.toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Ask Quinn' }));
    expect(screen.getByText('You are owed $7,050.')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'New chat' }));
    expect(screen.queryByText('You are owed $7,050.')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Close Quinn' }));
    expect(panel).not.toBeVisible();
  });
});
