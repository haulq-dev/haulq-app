/**
 * Ask Quinn: the conversation itself. QUINN_BUILD_PLAN.md 1.5.
 *
 * Two homes: the full `/quinn` screen (`variant="page"`), and the side panel
 * the floating button opens from any screen (`variant="panel"`,
 * `QuinnLauncher.tsx`). The conversation lives in this component's state: the
 * page starts a new one each visit, the panel keeps its one while it is
 * closed and the person moves between screens, until they press New chat.
 * Buying credits is web only. The iPhone app must never show a price, a buy
 * button or a purchase link (Apple 3.1.1), so none of this moves into
 * `@haulq/client`.
 */

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useOrgs, useSession } from './AuthGate.tsx';
import { QuinnAnswer } from './QuinnAnswer.tsx';
import { QuinnCard, type QuinnCardData } from './QuinnCard.tsx';
import { ErrorNote } from './ui.tsx';
import { request } from '../lib/api.ts';
import { askQuinnStream, QUINN_BALANCE_KEY, useQuinnBalance, type QuinnBalance, type QuinnEvent } from '../lib/quinn.ts';

/** From HaulQ_AI_Assistant_Scope.docx, "Data and disclaimer". */
const DISCLAIMER_LINE = 'Quinn is AI and can make mistakes. It reads your HaulQ data to answer.';
const DISCLAIMER_FULL =
  'Quinn is AI and can make mistakes. Check rates, dates and compliance details before you act on them. ' +
  'To answer you, Quinn reads your HaulQ data: loads, invoices, documents and settings. ' +
  'Your data is never used to train AI models.';
const DISCLAIMER_SEEN_KEY = 'haulq.quinn.disclaimerSeen';

/** Offered on an empty conversation. Each is answered by one reporting skill, so it shows a card. */
export const STARTER_QUESTIONS = [
  'Who owes me money right now?',
  'Which brokers pay me the most per mile?',
  'How did last month go?',
] as const;

/** Top-up packs from the scope: `pack` is the dollar price the checkout route takes. */
const PACKS = [
  { pack: 10, credits: 500 },
  { pack: 25, credits: 1300 },
  { pack: 50, credits: 2750 },
] as const;

interface Turn {
  key: number;
  question: string;
  answer: string;
  /** Skill calls still running, by tool use id. */
  tools: Record<string, string>;
  pending: boolean;
  messageId: string | null;
  credits: number;
  creditsLeft: number;
  feedback: 1 | -1 | null;
  error: string | null;
  followups: string[];
  /** Dashboard panels from reporting skills, one per skill, latest wins. */
  cards: QuinnCardData[];
}

function newTurn(key: number, question: string): Turn {
  return {
    key,
    question,
    answer: '',
    tools: {},
    pending: true,
    messageId: null,
    credits: 0,
    creditsLeft: 0,
    feedback: null,
    error: null,
    followups: [],
    cards: [],
  };
}

function applyEvent(turn: Turn, event: QuinnEvent): Turn {
  switch (event.type) {
    case 'text':
      return { ...turn, answer: turn.answer + event.delta };
    case 'tool_status': {
      const tools = { ...turn.tools };
      if (event.state === 'running') tools[event.toolUseId] = event.label;
      else delete tools[event.toolUseId];
      return { ...turn, tools };
    }
    case 'done':
      return {
        ...turn,
        pending: false,
        tools: {},
        messageId: event.messageId,
        credits: event.credits,
        creditsLeft: event.creditsAvailable,
      };
    case 'card':
      return event.card && typeof event.card === 'object'
        ? { ...turn, cards: [...turn.cards.filter((c) => c.source !== event.card.source), event.card] }
        : turn;
    case 'followups':
      return { ...turn, followups: Array.isArray(event.suggestions) ? event.suggestions.slice(0, 3) : [] };
    case 'error':
      return { ...turn, pending: false, tools: {}, error: event.explanation };
    default:
      return turn;
  }
}

function refreshDate(balance: QuinnBalance | undefined): string | null {
  if (!balance?.refreshesAt) return null;
  return new Date(balance.refreshesAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
}

function BuyCredits({ isOwner }: { isOwner: boolean }) {
  const [pack, setPack] = useState<number>(PACKS[0].pack);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  // Checkout is the owner's, like the subscription's.
  if (!isOwner) return <p className="text-sm text-slate">Your carrier's owner can buy more credits.</p>;

  const buy = async () => {
    setBusy(true);
    setError(null);
    try {
      const { url } = await request<{ url: string }>('/v1/billing/credits/checkout', { body: { pack } });
      window.location.assign(url);
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <select
          className="hq-input w-auto py-1 text-sm"
          aria-label="Credit pack"
          value={pack}
          onChange={(e) => setPack(Number(e.target.value))}
        >
          {PACKS.map((p) => (
            <option key={p.pack} value={p.pack}>
              ${p.pack} · {p.credits.toLocaleString('en-US')} credits
            </option>
          ))}
        </select>
        <button type="button" className="hq-btn hq-btn-brand" onClick={() => void buy()} disabled={busy}>
          {busy ? 'Opening checkout…' : 'Buy Credits'}
        </button>
      </div>
      <ErrorNote error={error} />
    </div>
  );
}

export interface QuinnChatProps {
  variant: 'page' | 'panel';
  /** Put in the box, never sent: sending costs credits. */
  initialDraft?: string;
  /** Panel only: the close button. */
  onClose?: () => void;
  /** Panel only: focus the box whenever this turns true. */
  open?: boolean;
}

export function QuinnChat({ variant, initialDraft = '', onClose, open }: QuinnChatProps) {
  const panel = variant === 'panel';
  const session = useSession();
  const orgs = useOrgs();
  const org = orgs.data?.items.find((o) => o.id === session?.orgId);
  const balance = useQuinnBalance({ role: org?.role, active: org?.status === 'active' });
  const queryClient = useQueryClient();

  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState(initialDraft);
  const [busy, setBusy] = useState(false);
  const [outOfCredits, setOutOfCredits] = useState(false);
  const [feedbackError, setFeedbackError] = useState<unknown>(null);
  const [showDisclaimer, setShowDisclaimer] = useState(() => !localStorage.getItem(DISCLAIMER_SEEN_KEY));
  const conversationId = useRef<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const nextKey = useRef(0);
  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (open) box.current?.focus();
  }, [open]);

  // Leaving mid-answer drops the stream, which charges nothing.
  useEffect(() => () => abort.current?.abort(), []);

  const lastAnswer = turns.at(-1)?.answer;
  useEffect(() => {
    if (turns.length > 0) end.current?.scrollIntoView?.({ block: 'nearest' });
  }, [turns.length, lastAnswer]);

  const update = (key: number, change: (turn: Turn) => Turn) =>
    setTurns((all) => all.map((t) => (t.key === key ? change(t) : t)));

  const ask = async (text: string) => {
    const question = text.trim();
    if (!question || busy) return;
    const key = nextKey.current++;
    setBusy(true);
    setDraft('');
    setTurns((all) => [...all, newTurn(key, question)]);
    const controller = new AbortController();
    abort.current = controller;
    let finished = false;
    try {
      await askQuinnStream(
        { question, conversationId: conversationId.current },
        (event) => {
          if (event.type === 'conversation') conversationId.current = event.conversationId;
          if (event.type === 'done') {
            finished = true;
            setOutOfCredits(false);
          }
          if (event.type === 'error') {
            finished = true;
            if (event.code === 'insufficient_credits') setOutOfCredits(true);
          }
          update(key, (t) => applyEvent(t, event));
        },
        controller.signal,
      );
      if (!finished) {
        update(key, (t) => ({ ...t, pending: false, tools: {}, error: 'The connection dropped before Quinn finished. Ask again.' }));
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      const explanation = err instanceof Error ? err.message : 'Something went wrong. Please try again.';
      update(key, (t) => ({ ...t, pending: false, tools: {}, error: explanation }));
    } finally {
      setBusy(false);
      void queryClient.invalidateQueries({ queryKey: QUINN_BALANCE_KEY });
    }
  };

  const rate = async (turn: Turn, value: 1 | -1) => {
    if (!turn.messageId) return;
    const feedback = turn.feedback === value ? null : value;
    setFeedbackError(null);
    update(turn.key, (t) => ({ ...t, feedback }));
    try {
      await request(`/v1/quinn/messages/${turn.messageId}/feedback`, { body: { feedback } });
    } catch (err) {
      update(turn.key, (t) => ({ ...t, feedback: turn.feedback }));
      setFeedbackError(err);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void ask(draft);
  };

  /** Panel only. Drops a running answer, which charges nothing, like leaving the page. */
  const newChat = () => {
    abort.current?.abort();
    conversationId.current = null;
    setTurns([]);
    setBusy(false);
    setOutOfCredits(false);
    setDraft('');
    box.current?.focus();
  };

  const dismissDisclaimer = () => {
    localStorage.setItem(DISCLAIMER_SEEN_KEY, '1');
    setShowDisclaimer(false);
  };

  if (balance.isError && !balance.data) {
    return <p className={panel ? 'p-4 text-slate' : 'text-slate'}>Quinn isn't available on this account.</p>;
  }

  const b = balance.data;
  const empty = outOfCredits || b?.available === 0;
  const low = !empty && b !== undefined && b.available < b.planCredits * 0.2;
  const refresh = refreshDate(b);
  const isOwner = org?.role === 'owner';

  const credits = b ? (
    <span className={`num whitespace-nowrap text-slate ${panel ? 'text-xs' : 'text-sm'}`}>
      {b.available.toLocaleString('en-US')} credits{panel ? '' : ' left'}
    </span>
  ) : null;
  const conversation = (
    <>
      {showDisclaimer && (
        <section role="note" aria-label="About Quinn" className="space-y-3 border border-line bg-wash p-4">
          <p className="text-sm text-slate">{DISCLAIMER_FULL}</p>
          <button type="button" className="hq-btn hq-btn-ghost" onClick={dismissDisclaimer}>
            Got it
          </button>
        </section>
      )}

      {low && (
        <section aria-label="Low credits" className="space-y-2 border border-warn bg-warn-50 p-4">
          <p className="text-sm text-warn">
            You're low on Quinn credits: {b.available.toLocaleString('en-US')} left.
            {refresh ? ` Plan credits refresh on ${refresh}.` : ''}
          </p>
          <BuyCredits isOwner={isOwner} />
        </section>
      )}

      {turns.length === 0 && (
        <section aria-label="Try asking" className="space-y-2">
          <p className="text-sm text-slate">Ask about your loads, invoices, documents or brokers. Try:</p>
          <div className="flex flex-wrap gap-2">
            {STARTER_QUESTIONS.map((q) => (
              <button
                key={q}
                type="button"
                className="border border-line px-3 py-1 text-left text-sm hover:border-brand"
                disabled={busy || empty}
                onClick={() => void ask(q)}
              >
                {q}
              </button>
            ))}
          </div>
        </section>
      )}

      <ol className="space-y-6">
        {turns.map((turn, i) => {
          const running = Object.values(turn.tools).join(' ');
          const status = running || (turn.answer ? '' : 'Thinking…');
          return (
            <li key={turn.key} className="space-y-2">
              <p className="ml-auto w-fit max-w-[85%] whitespace-pre-wrap bg-brand-50 px-4 py-2">{turn.question}</p>
              {turn.cards.map((card) => (
                <QuinnCard key={card.source} card={card} />
              ))}
              {turn.answer && <QuinnAnswer text={turn.answer} />}
              {turn.pending && status && <p className="text-sm text-slate">{status}</p>}
              {turn.error && (
                <p className="text-sm text-bad" role="alert">
                  {turn.error}
                </p>
              )}
              {turn.messageId && (
                <div className="flex flex-wrap items-center gap-3 text-xs text-slate">
                  <span className="num">
                    Used {turn.credits} {turn.credits === 1 ? 'credit' : 'credits'} ·{' '}
                    {turn.creditsLeft.toLocaleString('en-US')} left
                  </span>
                  {(
                    [
                      [1, 'Good answer', '👍'],
                      [-1, 'Bad answer', '👎'],
                    ] as const
                  ).map(([value, label, icon]) => (
                    <button
                      key={value}
                      type="button"
                      aria-label={label}
                      aria-pressed={turn.feedback === value}
                      className={`border px-2 py-1 ${turn.feedback === value ? 'border-brand bg-brand-100' : 'border-line'}`}
                      onClick={() => void rate(turn, value)}
                    >
                      {icon}
                    </button>
                  ))}
                </div>
              )}
              {i === turns.length - 1 && !turn.pending && turn.followups.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {turn.followups.map((suggestion) => (
                    <button
                      key={suggestion}
                      type="button"
                      className="border border-line px-3 py-1 text-sm hover:border-brand"
                      disabled={busy}
                      onClick={() => void ask(suggestion)}
                    >
                      {suggestion}
                    </button>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ol>
      <ErrorNote error={feedbackError} />

      {empty && (
        <section aria-label="Out of credits" className="space-y-2 border border-bad bg-bad-50 p-4">
          <p className="text-sm text-bad">
            {/* A question can be refused with a few credits left: it needs more than that to start. */}
            {b?.available ? "You don't have enough Quinn credits for that." : "You're out of Quinn credits."}{' '}
            {refresh ? `Plan credits refresh on ${refresh}.` : 'Plan credits refresh with your next monthly bill.'}
          </p>
          <BuyCredits isOwner={isOwner} />
        </section>
      )}

    </>
  );

  if (panel) {
    return (
      <div className="flex h-full flex-col">
        <header className="flex items-center gap-2 border-b border-line px-4 py-3">
          <h2 className="whitespace-nowrap text-lg">Ask Quinn</h2>
          <span className="ml-1 min-w-0 truncate">{credits}</span>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {turns.length > 0 && (
              <button type="button" className="hq-btn hq-btn-ghost whitespace-nowrap px-2 text-sm" onClick={newChat}>
                New chat
              </button>
            )}
            <button type="button" className="hq-btn hq-btn-ghost px-2" aria-label="Close Quinn" onClick={onClose}>
              <span aria-hidden>✕</span>
            </button>
          </div>
        </header>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
          {conversation}
          <div ref={end} />
        </div>
      <form onSubmit={submit} className={panel ? 'space-y-2 border-t border-line px-4 py-3' : 'space-y-2'}>
        <div className="flex gap-2">
          <textarea
            ref={box}
            className="hq-input min-w-0 flex-1"
            rows={panel ? 3 : 2}
            maxLength={4000}
            aria-label="Your question"
            placeholder="Ask about your loads, invoices, documents or brokers"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void ask(draft);
              }
            }}
          />
          <button type="submit" className="hq-btn hq-btn-primary self-end" disabled={busy || !draft.trim()}>
            Ask
          </button>
        </div>
        <p className="text-xs text-slate">{DISCLAIMER_LINE}</p>
      </form>
      </div>
    );
  }

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-2xl">Ask Quinn</h1>
        {credits}
      </header>
      {conversation}
      <form onSubmit={submit} className={panel ? 'space-y-2 border-t border-line px-4 py-3' : 'space-y-2'}>
        <div className="flex gap-2">
          <textarea
            ref={box}
            className="hq-input min-w-0 flex-1"
            rows={panel ? 3 : 2}
            maxLength={4000}
            aria-label="Your question"
            placeholder="Ask about your loads, invoices, documents or brokers"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void ask(draft);
              }
            }}
          />
          <button type="submit" className="hq-btn hq-btn-primary self-end" disabled={busy || !draft.trim()}>
            Ask
          </button>
        </div>
        <p className="text-xs text-slate">{DISCLAIMER_LINE}</p>
      </form>
      <div ref={end} />
    </div>
  );
}
