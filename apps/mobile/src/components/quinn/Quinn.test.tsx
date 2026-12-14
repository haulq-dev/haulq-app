/**
 * Quinn in the app: who sees it, asking before anything goes to the AI
 * provider (Apple 5.1.2(i)), no way to buy anything (3.1.1), and the answer
 * streaming in and being stopped.
 */

import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

const who = { role: 'owner', status: 'active' };
const navigate = vi.fn();

vi.mock('../../lib/api.ts', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api.ts')>('../../lib/api.ts');
  return { ...actual, request: vi.fn(), authedFetch: vi.fn() };
});
vi.mock('../../lib/haptics.ts', () => ({ tapFeedback: vi.fn(), successFeedback: vi.fn() }));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
  Link: ({ children }: { children: React.ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock('../AuthGate.tsx', () => ({
  useSession: () => ({ userId: 'me', orgId: 'o', orgName: 'Acme', role: who.role }),
  useOrgs: () => ({
    data: { userId: 'me', items: [{ id: 'o', name: 'Acme', role: who.role, status: who.status, plan: 'carrier' }] },
  }),
}));

import { authedFetch, request } from '../../lib/api.ts';
import { AI_CONSENT_KEY } from '../../lib/quinn.ts';
import { answerRequests, renderScreen } from '../../test-utils.tsx';
import { QuinnProvider, useQuinn } from './Quinn.tsx';
import { QuinnNoticed } from './QuinnNudges.tsx';
import { QuinnSettings } from './QuinnSettings.tsx';

const balance = (available: number) => ({ available, planCredits: 500, refreshesAt: '2027-01-15T12:00:00.000Z' });

const overdue = {
  id: 'overdue:1',
  type: 'overdue',
  title: '4 invoices are past due, $2,250.00 total.',
  dollarsAtStake: 2250,
  action: { kind: 'ask', label: 'Draft reminders', question: 'Which invoices are past due?' },
};
const uninvoiced = {
  id: 'not_invoiced:2',
  type: 'not_invoiced',
  title: 'Load 1053 was delivered and has no invoice.',
  dollarsAtStake: 1325,
  action: { kind: 'link', label: 'Draft the invoice', to: '/pay', search: { newFor: 'L53' } },
};

function world(available = 400, nudges: unknown[] = []) {
  answerRequests({
    '/v1/quinn/balance': balance(available),
    '/v1/quinn/nudges': { items: nudges },
    '/v1/quinn/messages/m1/feedback': undefined,
  });
}

/** The Loads screen's part, without the loads. */
function Home() {
  const quinn = useQuinn();
  return (
    <>
      <p>the loads</p>
      {quinn && <QuinnNoticed nudges={quinn.nudges} onAsk={quinn.open} />}
      <QuinnSettings />
    </>
  );
}

const render = () =>
  renderScreen(
    <QuinnProvider>
      <Home />
    </QuinnProvider>,
  );

const frame = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

/** A response whose frames the test sends one at a time. */
function stream() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  (authedFetch as Mock).mockResolvedValueOnce(new Response(body, { status: 200 }));
  return {
    send: (type: string, data: unknown) => controller.enqueue(encoder.encode(frame(type, data))),
    end: () => controller.close(),
  };
}

const done = { messageId: 'm1', conversationId: 'c1', stopReason: 'end_turn', credits: 3, creditsAvailable: 397 };

const openSheet = async (user = userEvent.setup()) => {
  await user.click(await screen.findByRole('button', { name: /^Ask Quinn/ }));
  return { user, sheet: screen.getByRole('dialog', { name: 'Ask Quinn' }) };
};

const box = () => screen.getByRole('textbox', { name: 'Your question' });
const starter = () => screen.getByRole('button', { name: /Who owes me money right now/ });

/**
 * Nothing here may sell anything or point at where it is sold. Checked over
 * the whole document, with every control and link.
 */
function expectNothingToBuy() {
  expect(document.body.textContent).not.toMatch(
    /\bbuy\b|purchase|subscri|upgrade|pricing|billing|checkout|stripe|top.up|website|haulq\.ai|https?:|\$\d+ ·|credit pack/i,
  );
  expect(document.querySelectorAll('a[href]')).toHaveLength(0);
  expect(screen.queryByRole('button', { name: /buy|purchase|upgrade|add credits|get credits/i })).not.toBeInTheDocument();
  expect(screen.queryByRole('combobox', { name: /pack/i })).not.toBeInTheDocument();
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(AI_CONSENT_KEY, 'allowed');
  (authedFetch as Mock).mockReset();
  (request as Mock).mockReset();
  navigate.mockReset();
  who.role = 'owner';
  who.status = 'active';
});

describe('who sees Quinn', () => {
  it.each(['owner', 'dispatcher', 'accountant'])('shows the button to a %s when Quinn is on', async (role) => {
    who.role = role;
    world();
    render();
    expect(await screen.findByRole('button', { name: 'Ask Quinn' })).toBeInTheDocument();
  });

  it('shows a driver nothing, and asks the API nothing', async () => {
    who.role = 'driver';
    world();
    render();
    await act(async () => {});
    expect(screen.getByText('the loads')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Quinn/ })).not.toBeInTheDocument();
    expect(request).not.toHaveBeenCalled();
  });

  it('shows nothing when Quinn is off for the account', async () => {
    answerRequests({});
    render();
    await waitFor(() => expect(request).toHaveBeenCalledWith('/v1/quinn/balance', undefined));
    await act(async () => {});
    expect(screen.queryByRole('button', { name: /Quinn/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/Quinn/)).not.toBeInTheDocument();
  });

  it("counts what Quinn noticed on the button, and opens the app's own screen for a link", async () => {
    world(400, [overdue, uninvoiced]);
    render();
    expect(await screen.findByRole('button', { name: 'Ask Quinn, 2 suggestions' })).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Draft the invoice' }));
    expect(navigate).toHaveBeenCalledWith({ to: '/pay/new', search: { loadId: 'L53' } });
  });

  it('puts a suggested question in the box without sending it', async () => {
    world(400, [overdue]);
    render();
    await userEvent.click(await screen.findByRole('button', { name: 'Draft reminders' }));
    expect(box()).toHaveValue('Which invoices are past due?');
    expect(authedFetch).not.toHaveBeenCalled();
  });
});

describe('AI data consent', () => {
  it('asks before the first question, naming what is sent and to whom', async () => {
    localStorage.clear();
    world();
    render();
    const { sheet } = await openSheet();

    const consent = within(sheet).getByRole('region', { name: 'Before you ask Quinn' });
    expect(consent).toHaveTextContent(/your question and the HaulQ records it needs/);
    expect(consent).toHaveTextContent('Anthropic');
    expect(consent).toHaveTextContent(/don't allow it to use that content to train its models/);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(authedFetch).not.toHaveBeenCalled();
  });

  it('keeps the box and starters off after "Not now", until reviewed and allowed', async () => {
    localStorage.clear();
    world(400, [overdue]);
    render();
    const { user, sheet } = await openSheet();
    // The suggestion card behind the sheet has a "Not now" of its own.
    await user.click(within(sheet).getByRole('button', { name: 'Not now' }));

    expect(localStorage.getItem(AI_CONSENT_KEY)).toBe('declined');
    expect(box()).toBeDisabled();
    expect(starter()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Ask' })).toBeDisabled();
    await user.click(starter());
    expect(authedFetch).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Review and allow' }));
    await user.click(screen.getByRole('button', { name: 'Allow' }));
    expect(localStorage.getItem(AI_CONSENT_KEY)).toBe('allowed');
    expect(box()).toBeEnabled();
    expect(starter()).toBeEnabled();
  });

  it('asks only once on a device', async () => {
    localStorage.clear();
    world();
    const first = render();
    const { user } = await openSheet();
    await user.click(screen.getByRole('button', { name: 'Allow' }));
    first.unmount();

    render();
    await openSheet();
    expect(screen.queryByRole('region', { name: 'Before you ask Quinn' })).not.toBeInTheDocument();
    expect(box()).toBeEnabled();
  });

  it('can be turned off and reviewed from More', async () => {
    world();
    render();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Turn off' }));
    expect(localStorage.getItem(AI_CONSENT_KEY)).toBe('declined');

    await user.click(screen.getByRole('button', { name: 'Review AI data sharing' }));
    await user.click(screen.getByRole('button', { name: 'Allow' }));
    expect(localStorage.getItem(AI_CONSENT_KEY)).toBe('allowed');
  });
});

describe('credits are read only (Guideline 3.1.1)', () => {
  it('shows the balance and nothing to buy', async () => {
    world(400);
    render();
    const { sheet } = await openSheet();
    expect(within(sheet).getByText('400 credits')).toBeInTheDocument();
    expectNothingToBuy();
  });

  it.each([
    [40, 'Your account is low on Quinn credits. The account owner can add more.'],
    [0, 'Your account is out of Quinn credits. The account owner can add more.'],
  ])('with %i left says who can add more, and nothing else', async (available, message) => {
    world(available);
    render();
    await openSheet();
    expect(screen.getByText(message)).toBeInTheDocument();
    if (available === 0) expect(starter()).toBeDisabled();
    expectNothingToBuy();
  });

  it("never shows the server's words when a question is refused for credits or the plan", async () => {
    world(2);
    const s = stream();
    render();
    const { user } = await openSheet();
    await user.type(box(), 'Who owes me?{Enter}');
    await act(async () => {
      s.send('error', { code: 'insufficient_credits', explanation: 'Buy more credits at https://app.haulq.ai/billing' });
      s.end();
    });
    expect(await screen.findByText('Your account is out of Quinn credits. The account owner can add more.')).toBeInTheDocument();
    expectNothingToBuy();

    (authedFetch as Mock).mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'not_entitled', explanation: 'Contact hello@haulq.ai to upgrade.' }), { status: 403 }),
    );
    await user.type(box(), 'Again{Enter}');
    expect(await screen.findByText("This isn't included in your carrier's HaulQ plan.")).toBeInTheDocument();
    expectNothingToBuy();
  });
});

describe('asking', () => {
  it('shows thinking, the lookup, the answer as it arrives, then the cost, cards and follow-ups', async () => {
    world();
    const s = stream();
    render();
    const { user } = await openSheet();
    await user.click(starter());

    expect(await screen.findByText('Thinking…')).toBeInTheDocument();
    expect(document.querySelector('[data-quinn-mood="thinking"]')).not.toBeNull();
    await act(async () => s.send('tool_status', { toolUseId: 't', label: 'Checking invoices…', state: 'running' }));
    expect(screen.getByText('Checking invoices…')).toBeInTheDocument();
    await act(async () => {
      s.send('card', {
        toolUseId: 't',
        card: { source: 'receivables_aging', title: 'Money owed to you', stats: [{ label: 'Still owed', value: 900, unit: 'usd' }] },
      });
      s.send('text', { delta: 'Bluestem owes' });
    });
    expect(screen.getByRole('region', { name: 'Money owed to you' })).toHaveTextContent('$900.00');
    expect(screen.getByText('Bluestem owes')).toBeInTheDocument();
    await act(async () => {
      s.send('text', { delta: ' **$900**.' });
      s.send('followups', { suggestions: ['Which are past due?'] });
      s.send('done', done);
      s.end();
    });

    expect(screen.getByText('$900')).toBeInTheDocument();
    expect(screen.getByText(/Used 3 credits · 397 left/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Which are past due?' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop answering' })).not.toBeInTheDocument();
    expect(JSON.parse((authedFetch as Mock).mock.calls[0]![1].body as string)).toEqual({
      question: 'Who owes me money right now?',
      conversationId: null,
    });

    const up = screen.getByRole('button', { name: 'Good answer' });
    await user.click(up);
    expect(up).toHaveAttribute('aria-pressed', 'true');
    expect(request).toHaveBeenCalledWith('/v1/quinn/messages/m1/feedback', { body: { feedback: 1 } });

    const copied = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    await user.click(screen.getByRole('button', { name: 'Copy answer' }));
    expect(copied).toHaveBeenCalledWith('Bluestem owes **$900**.');
  });

  it('Stop aborts the request and keeps what had arrived', async () => {
    world();
    const s = stream();
    render();
    const { user } = await openSheet();
    await user.type(box(), 'Who owes me?{Enter}');
    await act(async () => s.send('text', { delta: 'Bluestem' }));
    const { signal } = (authedFetch as Mock).mock.calls[0]![1] as { signal: AbortSignal };
    expect(signal.aborted).toBe(false);

    await user.click(screen.getByRole('button', { name: 'Stop answering' }));
    expect(signal.aborted).toBe(true);
    expect(screen.getByRole('button', { name: 'Ask' })).toBeInTheDocument();
    // Anything still in flight is ignored.
    await act(async () => {
      s.send('text', { delta: ' owes $900.' });
      s.end();
    });
    expect(screen.getByText('Bluestem')).toBeInTheDocument();
    expect(screen.queryByText(/owes \$900/)).not.toBeInTheDocument();
    expect(screen.queryByText(/connection dropped/)).not.toBeInTheDocument();
  });

  it('keeps the conversation when the sheet is closed and opened again', async () => {
    world();
    const s = stream();
    render();
    const { user } = await openSheet();
    await user.type(box(), 'Who owes me?{Enter}');
    await user.click(screen.getByRole('button', { name: 'Close Quinn' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await act(async () => {
      s.send('text', { delta: 'Still here.' });
      s.send('done', done);
      s.end();
    });
    await openSheet(user);
    expect(screen.getByText('Still here.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'New chat' }));
    expect(screen.queryByText('Still here.')).not.toBeInTheDocument();
  });
});

describe('the sheet', () => {
  it('closes on Escape, the dimmed edge, and a swipe down on its header', async () => {
    world();
    render();
    const user = userEvent.setup();
    await openSheet(user);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await openSheet(user);
    await user.click(screen.getByTestId('quinn-backdrop'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await openSheet(user);
    const handle = screen.getByTestId('quinn-handle');
    fireEvent(handle, new MouseEvent('pointerdown', { bubbles: true, clientY: 100 }));
    fireEvent(handle, new MouseEvent('pointermove', { bubbles: true, clientY: 300 }));
    fireEvent(handle, new MouseEvent('pointerup', { bubbles: true, clientY: 300 }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
