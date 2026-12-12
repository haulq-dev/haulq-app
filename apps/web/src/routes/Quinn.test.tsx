/**
 * Ask Quinn: the answer streams in, follow-up chips ask again, running out of
 * credits offers a pack, and the disclaimer shows in full only once.
 */
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

const role = { current: 'owner' };

vi.mock('../lib/api.ts', async () => {
  const actual = await vi.importActual<typeof import('../lib/api.ts')>('../lib/api.ts');
  return { ...actual, request: vi.fn(), authedFetch: vi.fn() };
});
vi.mock('../components/AuthGate.tsx', () => ({
  useSession: () => ({ userId: 'me', orgId: 'o', orgName: 'Acme' }),
  useOrgs: () => ({
    data: { userId: 'me', items: [{ id: 'o', name: 'Acme', role: role.current, status: 'active', plan: 'carrier' }] },
  }),
}));

import { authedFetch, request } from '../lib/api.ts';
import { answerRequests, renderScreen } from '../test-utils.tsx';
import { QuinnScreen } from './Quinn.tsx';

const balance = (available: number) => ({ available, planCredits: 500, refreshesAt: '2027-01-15T12:00:00.000Z' });

function world(available = 400, overrides: Record<string, unknown> = {}) {
  answerRequests({ '/v1/quinn/balance': balance(available), ...overrides });
}

const frame = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

/** A response whose frames the test sends one at a time. */
function stream() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  (authedFetch as Mock).mockResolvedValueOnce(new Response(body, { status: 200 }));
  return {
    raw: (chunk: string) => controller.enqueue(encoder.encode(chunk)),
    send: (type: string, data: unknown) => controller.enqueue(encoder.encode(frame(type, data))),
    end: () => controller.close(),
  };
}

const done = { messageId: 'm1', conversationId: 'c1', stopReason: 'end_turn', credits: 3, creditsAvailable: 397 };

async function askQuestion(text = 'Who owes me?') {
  const user = userEvent.setup();
  await user.type(screen.getByRole('textbox', { name: 'Your question' }), `${text}{Enter}`);
  return user;
}

const sentBody = (call: number) => JSON.parse((authedFetch as Mock).mock.calls[call]![1].body as string);

beforeEach(() => {
  localStorage.clear();
  (authedFetch as Mock).mockReset();
  (request as Mock).mockReset();
  role.current = 'owner';
});

describe('streaming', () => {
  it('shows the lookup, the text as it arrives, then what it cost', async () => {
    world();
    const s = stream();
    renderScreen(<QuinnScreen />);
    await askQuestion();

    s.send('conversation', { conversationId: 'c1', questionId: 'q', model: 'm', entryPoint: 'chat' });
    s.send('tool_status', { toolUseId: 't1', tool: 'list_invoices', label: 'Checking invoices…', state: 'running' });
    expect(await screen.findByText('Checking invoices…')).toBeInTheDocument();

    s.send('tool_status', { toolUseId: 't1', tool: 'list_invoices', label: 'Checking invoices…', state: 'done' });
    // A frame split across two chunks still reads.
    const half = frame('text', { delta: 'Bluestem owes' });
    s.raw(half.slice(0, 11));
    s.raw(half.slice(11));
    expect(await screen.findByText('Bluestem owes')).toBeInTheDocument();
    expect(screen.queryByText('Checking invoices…')).not.toBeInTheDocument();
    expect(screen.queryByText(/Used/)).not.toBeInTheDocument();

    s.send('text', { delta: ' $900.' });
    s.send('done', done);
    s.end();
    expect(await screen.findByText('Bluestem owes $900.')).toBeInTheDocument();
    expect(screen.getByText(/Used 3 credits · 397 left/)).toBeInTheDocument();
    expect(sentBody(0)).toEqual({ question: 'Who owes me?', conversationId: null });
  });

  it('sends thumbs up to the feedback route', async () => {
    world(400, { '/v1/quinn/messages/m1/feedback': undefined });
    const s = stream();
    renderScreen(<QuinnScreen />);
    const user = await askQuestion();
    s.send('done', done);
    s.end();

    const up = await screen.findByRole('button', { name: 'Good answer' });
    await user.click(up);
    expect(up).toHaveAttribute('aria-pressed', 'true');
    expect(request).toHaveBeenCalledWith('/v1/quinn/messages/m1/feedback', { body: { feedback: 1 } });
  });

  it('says so when the stream ends without finishing', async () => {
    world();
    const s = stream();
    renderScreen(<QuinnScreen />);
    await askQuestion();
    s.send('text', { delta: 'Half' });
    s.end();
    expect(await screen.findByRole('alert')).toHaveTextContent('connection dropped');
  });
});

describe('follow-up chips', () => {
  it('shows up to three, and a tap asks it in the same conversation', async () => {
    world();
    const first = stream();
    renderScreen(<QuinnScreen />);
    const user = await askQuestion();
    first.send('conversation', { conversationId: 'c1' });
    first.send('done', done);
    first.send('followups', { suggestions: ['Which is oldest?', 'Draft reminders', 'By broker', 'A fourth'] });
    first.end();

    const chip = await screen.findByRole('button', { name: 'Which is oldest?' });
    expect(screen.getByRole('button', { name: 'By broker' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'A fourth' })).not.toBeInTheDocument();

    stream().end();
    await user.click(chip);
    await waitFor(() => expect(authedFetch).toHaveBeenCalledTimes(2));
    expect(sentBody(1)).toEqual({ question: 'Which is oldest?', conversationId: 'c1' });
    expect(screen.queryByRole('button', { name: 'Draft reminders' })).not.toBeInTheDocument();
  });

  it('shows none when the event is absent', async () => {
    world();
    const s = stream();
    renderScreen(<QuinnScreen />);
    await askQuestion();
    s.send('done', done);
    s.end();
    await screen.findByText(/Used 3 credits/);
    expect(screen.getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent)).toEqual([
      'Got it',
      'Copy answer',
      'Good answer',
      'Bad answer',
      'Ask',
    ]);
  });
});

describe('credits', () => {
  it('warns under 20% of the plan month', async () => {
    world(99);
    renderScreen(<QuinnScreen />);
    expect(await screen.findByText(/low on Quinn credits: 99 left/)).toHaveTextContent('January 15');
    expect(screen.getByRole('button', { name: 'Buy Credits' })).toBeInTheDocument();
  });

  it('does not warn at 20% or more', async () => {
    world(100);
    renderScreen(<QuinnScreen />);
    expect(await screen.findByText('100 credits left')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Buy Credits' })).not.toBeInTheDocument();
  });

  it('on the out-of-credits event, shows the refresh date and buys the chosen pack', async () => {
    const checkout = vi.fn(() => new Promise(() => {}));
    world(400, { '/v1/billing/credits/checkout': checkout });
    const s = stream();
    renderScreen(<QuinnScreen />);
    const user = await askQuestion();
    s.send('error', { code: 'insufficient_credits', explanation: 'Not enough credits.' });
    s.end();

    expect(await screen.findByText(/enough Quinn credits/)).toHaveTextContent('January 15');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Credit pack' }), '25');
    await user.click(screen.getByRole('button', { name: 'Buy Credits' }));
    expect(checkout).toHaveBeenCalledWith({ body: { pack: 25 } });
  });

  it('offers a dispatcher no purchase', async () => {
    role.current = 'dispatcher';
    world(0);
    renderScreen(<QuinnScreen />);
    expect(await screen.findByText(/owner can buy more credits/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Buy Credits' })).not.toBeInTheDocument();
  });

  it('the daily limit shows its message and no purchase', async () => {
    world();
    const s = stream();
    renderScreen(<QuinnScreen />);
    await askQuestion();
    s.send('error', { code: 'daily_limit', explanation: "Quinn's daily limit is reached." });
    s.end();
    expect(await screen.findByRole('alert')).toHaveTextContent('daily limit');
    expect(screen.queryByRole('button', { name: 'Buy Credits' })).not.toBeInTheDocument();
  });
});

describe('starters and stop', () => {
  it('with no credits, the starters are disabled and say why', async () => {
    world(0);
    renderScreen(<QuinnScreen />);
    expect(await screen.findByText('You need Quinn credits to ask. See below.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Who owes me money/ })).toBeDisabled();
  });

  it('a starter asks it; Stop ends the answer and the box is usable again', async () => {
    world();
    const s = stream();
    renderScreen(<QuinnScreen />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Who owes me money/ }));
    await waitFor(() => expect(authedFetch).toHaveBeenCalledTimes(1));
    expect(sentBody(0)).toEqual({ question: 'Who owes me money right now?', conversationId: null });
    await user.click(screen.getByRole('button', { name: 'Stop answering' }));
    expect(screen.getByText('Stopped.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ask' })).toBeInTheDocument();
    s.end();
  });
});

describe('disclaimer', () => {
  it('shows the full text once, and the short line always', async () => {
    world();
    const { unmount } = renderScreen(<QuinnScreen />);
    const user = userEvent.setup();
    expect(screen.getByText(/never used to train AI models/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Got it' }));
    expect(screen.queryByText(/never used to train AI models/)).not.toBeInTheDocument();
    unmount();

    renderScreen(<QuinnScreen />);
    expect(screen.queryByText(/never used to train AI models/)).not.toBeInTheDocument();
    expect(screen.getByText('Quinn is AI and can make mistakes. It reads your HaulQ data to answer.')).toBeInTheDocument();
  });
});

describe('opened from a nudge', () => {
  it('fills the question from ?q= but does not send it', async () => {
    world();
    window.history.pushState({}, '', '/quinn?q=Which%20invoices%20are%20past%20due%3F');
    try {
      renderScreen(<QuinnScreen />);
      expect(await screen.findByRole('textbox', { name: 'Your question' })).toHaveValue('Which invoices are past due?');
      expect(authedFetch).not.toHaveBeenCalled();
    } finally {
      window.history.pushState({}, '', '/');
    }
  });
});
