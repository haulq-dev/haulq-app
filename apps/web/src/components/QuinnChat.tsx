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
import { QuinnMascot, type QuinnMood } from './QuinnMascot.tsx';
import { QuinnSuggestionRows, useQuinnNudges } from './QuinnNudges.tsx';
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
          className="hq-input w-auto rounded-full py-1 text-sm"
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
        <button type="button" className="hq-btn hq-btn-brand rounded-full" onClick={() => void buy()} disabled={busy}>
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
  /** Panel only: put this text in the box (a Today suggestion). `n` changes each time. */
  prefill?: { text: string; n: number } | null;
  /** Panel only: how Quinn is doing, so the floating button can show it while the panel is closed. */
  onMood?: (mood: QuinnMood) => void;
}

export function QuinnChat({ variant, initialDraft = '', onClose, open, prefill, onMood }: QuinnChatProps) {
  const panel = variant === 'panel';
  const session = useSession();
  const orgs = useOrgs();
  const org = orgs.data?.items.find((o) => o.id === session?.orgId);
  const balance = useQuinnBalance({ role: org?.role, active: org?.status === 'active' });
  const queryClient = useQueryClient();
  // Today's suggestions, listed on the welcome. Quinn is off when the balance has no data.
  const nudges = useQuinnNudges(Boolean(balance.data));

  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState(initialDraft);
  const [busy, setBusy] = useState(false);
  const [outOfCredits, setOutOfCredits] = useState(false);
  const [feedbackError, setFeedbackError] = useState<unknown>(null);
  const [showDisclaimer, setShowDisclaimer] = useState(() => !localStorage.getItem(DISCLAIMER_SEEN_KEY));
  const conversationId = useRef<string | null>(null);
  const [justDone, setJustDone] = useState(false);
  const wasBusy = useRef(false);
  const abort = useRef<AbortController | null>(null);
  const nextKey = useRef(0);
  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  // "Done" shows for a moment when an answer finishes, then Quinn is ready again.
  const lastDone = turns.at(-1)?.messageId;
  useEffect(() => {
    if (busy) {
      wasBusy.current = true;
      setJustDone(false);
      return;
    }
    if (!wasBusy.current) return;
    wasBusy.current = false;
    if (!lastDone) return;
    setJustDone(true);
    const timer = setTimeout(() => setJustDone(false), 2400);
    return () => clearTimeout(timer);
  }, [busy, lastDone]);
  const mood: QuinnMood = busy ? 'thinking' : justDone ? 'done' : 'ready';
  useEffect(() => {
    onMood?.(mood);
  }, [mood, onMood]);

  useEffect(() => {
    if (open) box.current?.focus();
  }, [open]);

  useEffect(() => {
    if (prefill) {
      setDraft(prefill.text.slice(0, 500));
      box.current?.focus();
    }
  }, [prefill]);

  // The box grows with what is typed, up to about six lines.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
    // A scrollbar only once it stops growing.
    el.style.overflowY = el.scrollHeight > 160 ? 'auto' : 'hidden';
  }, [draft]);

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

  /** Stops the answer being written. Like leaving mid-answer, it charges nothing. */
  const stop = () => {
    const running = turns.at(-1);
    abort.current?.abort();
    setBusy(false);
    if (running?.pending) {
      update(running.key, (t) => ({ ...t, pending: false, tools: {}, error: t.answer ? null : 'Stopped.' }));
    }
    box.current?.focus();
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

  const creditsLabel = b ? `${b.available.toLocaleString('en-US')} credits` : null;
  // Why the starter questions can't be asked right now, said beside them.
  const startersBlocked = empty ? 'You need Quinn credits to ask. See below.' : null;

  const conversation = (
    <>
      {showDisclaimer && (
        <section role="note" aria-label="About Quinn" className="quinn-rise space-y-3 rounded-2xl bg-wash p-4">
          <p className="text-sm leading-relaxed text-slate">{DISCLAIMER_FULL}</p>
          <button type="button" className="rounded-full bg-ink px-4 py-1.5 text-sm text-white hover:bg-ink-900" onClick={dismissDisclaimer}>
            Got it
          </button>
        </section>
      )}

      {low && (
        <section aria-label="Low credits" className="space-y-2 rounded-2xl border border-warn/30 bg-warn-50 p-4">
          <p className="text-sm text-warn">
            You're low on Quinn credits: {b.available.toLocaleString('en-US')} left.
            {refresh ? ` Plan credits refresh on ${refresh}.` : ''}
          </p>
          <BuyCredits isOwner={isOwner} />
        </section>
      )}

      {turns.length === 0 && (
        <>
          <div className="quinn-rise flex flex-col items-center px-2 pt-4 text-center">
            <QuinnMascot size={nudges.length > 0 ? 'lg' : 'xl'} mood={mood} className="quinn-breathe" />
            <p className="mt-3 font-display text-2xl text-ink">Hi, I'm Quinn.</p>
            <p className="mt-1 max-w-xs text-sm text-slate">Ask me about your loads, invoices, documents or brokers.</p>
          </div>
          <QuinnSuggestionRows
            nudges={nudges}
            onAsk={(question) => {
              setDraft(question.slice(0, 500));
              box.current?.focus();
            }}
            onNavigate={panel ? onClose : undefined}
          />
          <section aria-label="Try asking" className="quinn-rise space-y-2 pt-2">
            <p className="px-1 text-xs font-medium tracking-wide text-mute uppercase">Try asking</p>
            {STARTER_QUESTIONS.map((q) => (
              <button
                key={q}
                type="button"
                className="group flex w-full items-center justify-between gap-3 rounded-2xl border border-line/80 bg-white px-4 py-3 text-left text-sm text-ink shadow-[0_1px_2px_rgba(15,46,78,0.05)] transition hover:-translate-y-px hover:border-brand/40 hover:shadow-md active:translate-y-0 disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:translate-y-0 disabled:hover:border-line/80 disabled:hover:shadow-none"
                disabled={busy || empty}
                onClick={() => void ask(q)}
              >
                <span>{q}</span>
                <ArrowIcon className="h-4 w-4 shrink-0 text-mute transition group-hover:translate-x-0.5 group-hover:text-brand group-disabled:hidden" />
              </button>
            ))}
            {startersBlocked && <p className="px-1 text-xs text-slate">{startersBlocked}</p>}
          </section>
        </>
      )}

      <ol className="space-y-7">
        {turns.map((turn, i) => {
          const running = Object.values(turn.tools).join(' ');
          const status = running || (turn.answer ? '' : 'Thinking…');
          return (
            <li key={turn.key} className="space-y-4">
              <div className="quinn-rise flex items-start gap-3">
                <span aria-hidden className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-ink/[0.07] text-ink/60">
                  <PersonIcon className="h-4 w-4" />
                </span>
                <p className="max-w-[85%] whitespace-pre-wrap rounded-[18px] rounded-tl-md bg-ink/[0.06] px-4 py-2.5 text-[15px] leading-snug text-ink">
                  {turn.question}
                </p>
              </div>
              <div className="flex gap-3">
                <QuinnMascot size="sm" mood={turn.pending ? 'thinking' : 'ready'} className="mt-0.5" />
                <div className="min-w-0 flex-1 space-y-3">
                  {turn.cards.map((card) => (
                    <div key={card.source} className="quinn-rise">
                      <QuinnCard card={card} />
                    </div>
                  ))}
                  {turn.answer && <QuinnAnswer text={turn.answer} />}
                  {turn.pending && status && <p className="quinn-shimmer pt-1 text-sm">{status}</p>}
                  {turn.error && (
                    <p className="text-sm text-bad" role="alert">
                      {turn.error}
                    </p>
                  )}
                  {turn.messageId && (
                    <div className="flex flex-wrap items-center gap-1 text-xs text-mute">
                      <CopyButton text={turn.answer} />
                      {(
                        [
                          [1, 'Good answer', ThumbUpIcon],
                          [-1, 'Bad answer', ThumbDownIcon],
                        ] as const
                      ).map(([value, label, Icon]) => (
                        <button
                          key={value}
                          type="button"
                          aria-label={label}
                          title={label}
                          aria-pressed={turn.feedback === value}
                          className={`flex h-7 w-7 items-center justify-center rounded-full transition ${
                            turn.feedback === value ? 'bg-brand-50 text-brand' : 'hover:bg-ink/5 hover:text-ink'
                          }`}
                          onClick={() => void rate(turn, value)}
                        >
                          <Icon className="h-4 w-4" />
                        </button>
                      ))}
                      <span className="num ml-1">
                        Used {turn.credits} {turn.credits === 1 ? 'credit' : 'credits'} ·{' '}
                        {turn.creditsLeft.toLocaleString('en-US')} left
                      </span>
                    </div>
                  )}
                  {i === turns.length - 1 && !turn.pending && turn.followups.length > 0 && (
                    <div className="quinn-rise flex flex-wrap gap-2">
                      {turn.followups.map((suggestion) => (
                        <button
                          key={suggestion}
                          type="button"
                          className="rounded-full border border-line bg-white px-3.5 py-1.5 text-left text-sm text-ink transition hover:border-brand/50 hover:bg-brand-50 disabled:cursor-not-allowed disabled:opacity-45"
                          disabled={busy}
                          onClick={() => void ask(suggestion)}
                        >
                          {suggestion}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ol>
      <ErrorNote error={feedbackError} />

      {empty && (
        <section aria-label="Out of credits" className="space-y-2 rounded-2xl border border-bad/25 bg-bad-50 p-4">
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

  const composer = (
    <form onSubmit={submit} className={panel ? 'px-4 pt-2 pb-3' : 'sticky bottom-4'}>
      <div className="flex items-end gap-2 rounded-[22px] border border-line bg-white py-1.5 pr-1.5 pl-4 shadow-[0_2px_12px_rgba(15,46,78,0.08)] transition focus-within:border-brand/50 focus-within:ring-4 focus-within:ring-brand/10">
        <textarea
          ref={box}
          className="quinn-input max-h-40 min-w-0 flex-1 resize-none overflow-hidden bg-transparent py-2 text-[15px] leading-snug text-ink outline-none placeholder:text-mute focus:outline-none focus-visible:outline-none"
          rows={1}
          maxLength={4000}
          aria-label="Your question"
          placeholder="Ask Quinn anything about your business"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void ask(draft);
            }
          }}
        />
        {busy ? (
          <button
            key="stop"
            type="button"
            aria-label="Stop answering"
            title="Stop"
            onClick={stop}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[14px] bg-ink text-white transition hover:bg-ink-900"
          >
            <span className="block h-3 w-3 rounded-[3px] bg-white" />
          </button>
        ) : (
          <button
            key="send"
            type="submit"
            aria-label="Ask"
            title="Ask"
            disabled={!draft.trim()}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[14px] bg-brand text-white shadow-[0_4px_12px_-3px_rgba(255,104,0,0.55)] transition hover:bg-brand-600 active:scale-95 disabled:scale-100 disabled:bg-line disabled:text-white disabled:shadow-none"
          >
            <SendIcon className="h-4 w-4" />
          </button>
        )}
      </div>
      <p className="mt-2 text-center text-[11px] text-mute">{DISCLAIMER_LINE}</p>
    </form>
  );

  if (panel) {
    return (
      <div className="flex h-full flex-col">
        <header className="flex items-center gap-3 border-b border-line/60 px-5 pt-4 pb-3">
          <QuinnMascot size="md" mood={mood} />
          <div className="min-w-0">
            <h2 className="font-display text-xl leading-tight text-ink">Quinn</h2>
            <p className="truncate text-xs text-slate">Your AI operating assistant</p>
            {creditsLabel && <p className="num truncate text-[11px] text-mute">{creditsLabel}</p>}
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {turns.length > 0 && (
              <button type="button" aria-label="New chat" title="New chat" className={ICON_BUTTON} onClick={newChat}>
                <ComposeIcon className="h-[18px] w-[18px]" />
              </button>
            )}
            <button type="button" aria-label="Close Quinn" title="Close" className={ICON_BUTTON} onClick={onClose}>
              <CloseIcon className="h-[18px] w-[18px]" />
            </button>
          </div>
        </header>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-5">
          {conversation}
          <div ref={end} />
        </div>
        {composer}
      </div>
    );
  }

  return (
    <div className="quinn-scope mx-auto flex max-w-3xl flex-col gap-5">
      <header className="flex flex-wrap items-center gap-3">
        <QuinnMascot size="md" mood={mood} />
        <h1 className="text-2xl">Ask Quinn</h1>
        {creditsLabel && (
          <span className="num ml-auto rounded-full bg-wash px-3 py-1 text-xs text-slate">{creditsLabel} left</span>
        )}
      </header>
      {conversation}
      {composer}
      <div ref={end} />
    </div>
  );
}

const ICON_BUTTON =
  'flex h-9 w-9 items-center justify-center rounded-full text-slate transition hover:bg-ink/5 hover:text-ink';

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard refused (an insecure page, a denied permission): nothing to show.
    }
  };
  return (
    <button
      type="button"
      aria-label={copied ? 'Copied' : 'Copy answer'}
      title={copied ? 'Copied' : 'Copy'}
      className="flex h-7 w-7 items-center justify-center rounded-full transition hover:bg-ink/5 hover:text-ink"
      onClick={() => void copy()}
    >
      {copied ? <CheckIcon className="h-4 w-4 text-ok" /> : <CopyIcon className="h-4 w-4" />}
    </button>
  );
}

type IconProps = { className?: string };
const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;

function ArrowIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} {...stroke} aria-hidden>
      <path d="M5 12h14M13 6l6 6-6 6" />
    </svg>
  );
}
function PersonIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
      <circle cx="12" cy="8" r="4" />
      <path d="M4.5 20c.4-4 3.4-6 7.5-6s7.1 2 7.5 6c0 .6-.4 1-1 1h-13c-.6 0-1-.4-1-1z" />
    </svg>
  );
}
function SendIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} {...stroke} strokeWidth={2.2} aria-hidden>
      <path d="M12 19V5M6 11l6-6 6 6" />
    </svg>
  );
}
function CopyIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} {...stroke} aria-hidden>
      <rect x="9" y="9" width="11" height="11" rx="2.5" />
      <path d="M5 15V6.5A2.5 2.5 0 0 1 7.5 4H15" />
    </svg>
  );
}
function CheckIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} {...stroke} strokeWidth={2.2} aria-hidden>
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}
function ThumbUpIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} {...stroke} aria-hidden>
      <path d="M7 10v10H4.5A1.5 1.5 0 0 1 3 18.5v-7A1.5 1.5 0 0 1 4.5 10H7zm0 0l3.6-6.3a1.6 1.6 0 0 1 2.9 1.2L12.8 9h5.4a2 2 0 0 1 2 2.4l-1.3 6.8a2.2 2.2 0 0 1-2.2 1.8H7" />
    </svg>
  );
}
function ThumbDownIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} {...stroke} aria-hidden>
      <path d="M17 14V4h2.5A1.5 1.5 0 0 1 21 5.5v7a1.5 1.5 0 0 1-1.5 1.5H17zm0 0l-3.6 6.3a1.6 1.6 0 0 1-2.9-1.2l.7-4.1H5.8a2 2 0 0 1-2-2.4l1.3-6.8A2.2 2.2 0 0 1 7.3 4H17" />
    </svg>
  );
}
function ComposeIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} {...stroke} aria-hidden>
      <path d="M12 4H6.5A2.5 2.5 0 0 0 4 6.5v11A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5V12" />
      <path d="M17.6 3.6a2 2 0 0 1 2.8 2.8L12 14.8l-3.5.7.7-3.5 8.4-8.4z" />
    </svg>
  );
}
function CloseIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" className={className} {...stroke} aria-hidden>
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}
