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
vi.mock('./AuthGate.tsx', () => ({
  useSession: () => ({ userId: 'me', orgId: 'o', orgName: 'Acme' }),
  useOrgs: () => ({
    data: { userId: 'me', items: [{ id: 'o', name: 'Acme', role: 'owner', status: 'active', plan: 'carrier' }] },
  }),
}));

import { authedFetch, request } from '../lib/api.ts';
import { answerRequests, renderScreen } from '../test-utils.tsx';
import { QuinnLauncher } from './QuinnLauncher.tsx';
import { STARTER_QUESTIONS } from './QuinnChat.tsx';

const frame = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

beforeEach(() => {
  localStorage.clear();
  (authedFetch as Mock).mockReset();
  (request as Mock).mockReset();
  answerRequests({ '/v1/quinn/balance': { available: 400, planCredits: 500, refreshesAt: '2027-01-15T12:00:00.000Z' } });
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
