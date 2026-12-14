/**
 * The conversation inside Quinn's sheet: the web panel (`apps/web/src/
 * components/QuinnChat.tsx`) on a phone. The turns live in the host
 * (`Quinn.tsx`), so closing the sheet keeps them and an answer keeps arriving.
 *
 * **Credits are read-only here.** No buy button, no pack, no price, no link to
 * anywhere they are sold, and no "go to the website" (Apple Guideline 3.1.1,
 * the rule the app was rejected under once). Running low or out says who can
 * add more, and nothing about how.
 */

import {
  QUINN_STARTER_QUESTIONS,
  type QuinnBalance,
  type QuinnNudge,
  type QuinnTurn,
  type useQuinnConversation,
} from '@haulq/client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { tapFeedback } from '../../lib/haptics.ts';
import type { AiConsent } from '../../lib/quinn.ts';
import { ErrorNote } from '../ui.tsx';
import { QuinnAnswer } from './QuinnAnswer.tsx';
import { QuinnCard } from './QuinnCard.tsx';
import { QuinnMascot } from './QuinnMascot.tsx';
import { QuinnSuggestionRows } from './QuinnNudges.tsx';

export const OUT_OF_CREDITS = 'Your account is out of Quinn credits. The account owner can add more.';
export const LOW_CREDITS = 'Your account is low on Quinn credits. The account owner can add more.';

/**
 * What a failed question says. The server's own words are used only where
 * they can't be a pitch to pay: the plan and subscription refusals name
 * upgrading, and the app words credits its own way.
 */
function errorText(turn: QuinnTurn): string | null {
  if (!turn.error) return null;
  switch (turn.errorCode) {
    case 'insufficient_credits':
      return "Quinn didn't answer this one. Nothing was charged.";
    case 'not_entitled':
      return "This isn't included in your carrier's HaulQ plan.";
    case 'subscription_inactive':
      return "This carrier's HaulQ account isn't active right now.";
    default:
      return turn.error;
  }
}

export interface QuinnChatProps {
  chat: ReturnType<typeof useQuinnConversation>;
  balance: QuinnBalance;
  nudges: QuinnNudge[];
  consent: AiConsent;
  draft: string;
  setDraft: (draft: string) => void;
  /** Shows the consent screen again. */
  onReviewConsent: () => void;
  /** Closes the sheet, before going to a suggestion's screen. */
  onNavigate: () => void;
}

export function QuinnChat({ chat, balance, nudges, consent, draft, setDraft, onReviewConsent, onNavigate }: QuinnChatProps) {
  const { turns, busy, mood, outOfCredits, feedbackError } = chat;
  const allowed = consent === 'allowed';
  const empty = outOfCredits || balance.available === 0;
  const low = !empty && balance.available < balance.planCredits * 0.2;

  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  // The box grows with what is typed, up to about five lines.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
    el.style.overflowY = el.scrollHeight > 128 ? 'auto' : 'hidden';
  }, [draft]);

  // Follows the newest answer down, including the credits line and follow-ups
  // that arrive when it finishes. Rating an older answer doesn't move.
  const last = turns.at(-1);
  useEffect(() => {
    if (turns.length > 0) end.current?.scrollIntoView?.({ block: 'end' });
  }, [turns.length, last?.answer, last?.cards.length, last?.pending]);

  /** Nothing is sent without consent: the buttons that would are off, and this checks again. */
  const ask = (text: string) => {
    if (!allowed || !text.trim() || busy) return;
    tapFeedback();
    setDraft('');
    void chat.ask(text);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    ask(draft);
  };

  return (
    <>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-4 py-4">
        {!allowed && (
          <section role="note" aria-label="Quinn is off" className="space-y-3 rounded-2xl bg-wash p-4">
            <p className="text-sm text-slate">
              Quinn can't answer until you allow it to send your question and records to Anthropic, its AI provider.
            </p>
            <button type="button" className="min-h-9 rounded-full bg-quinn px-4 text-sm font-semibold text-white" onClick={onReviewConsent}>
              Review and allow
            </button>
          </section>
        )}

        {low && (
          <p role="note" className="rounded-2xl bg-warn-50 p-4 text-sm text-warn">
            {LOW_CREDITS}
          </p>
        )}

        {turns.length === 0 && (
          <>
            <div className="quinn-rise flex flex-col items-center px-2 pt-2 text-center">
              <QuinnMascot size={nudges.length > 0 ? 'lg' : 'xl'} mood={mood} className="quinn-breathe" />
              <p className="mt-3 text-2xl font-bold text-quinn">Hi, I'm Quinn.</p>
              <p className="mt-1 max-w-xs text-sm text-slate">Ask me about your loads, invoices, documents or brokers.</p>
            </div>
            <QuinnSuggestionRows
              nudges={nudges}
              onAsk={(question) => {
                setDraft(question.slice(0, 500));
                box.current?.focus();
              }}
              onNavigate={onNavigate}
            />
            <section aria-label="Try asking" className="quinn-rise space-y-2 pt-2">
              <p className="px-1 text-xs font-medium tracking-wide text-mute uppercase">Try asking</p>
              {QUINN_STARTER_QUESTIONS.map((q) => (
                <button key={q} type="button" className="quinn-row" disabled={!allowed || busy || empty} onClick={() => ask(q)}>
                  <span>{q}</span>
                  <span className="shrink-0 text-lg text-mute" aria-hidden>
                    ›
                  </span>
                </button>
              ))}
            </section>
          </>
        )}

        <ol className="space-y-6">
          {turns.map((turn, i) => {
            const status = Object.values(turn.tools).join(' ') || (turn.answer ? '' : 'Thinking…');
            const error = errorText(turn);
            return (
              <li key={turn.key} className="space-y-3">
                <div className="quinn-rise flex justify-end">
                  <p className="max-w-[85%] rounded-[18px] rounded-br-md bg-wash px-4 py-2.5 text-[15px] leading-snug whitespace-pre-wrap">
                    {turn.question}
                  </p>
                </div>
                <div className="flex gap-2.5">
                  <QuinnMascot size="xs" mood={turn.pending ? 'thinking' : 'ready'} className="mt-0.5" />
                  <div className="min-w-0 flex-1 space-y-3 text-[15px] leading-snug select-text">
                    {turn.cards.map((card) => (
                      <div key={card.source} className="quinn-rise">
                        <QuinnCard card={card} />
                      </div>
                    ))}
                    {turn.answer && <QuinnAnswer text={turn.answer} />}
                    {turn.pending && status && <p className="quinn-shimmer pt-1 text-sm">{status}</p>}
                    {error && (
                      <p className="text-sm text-bad" role="alert">
                        {error}
                      </p>
                    )}
                    {turn.messageId && (
                      <div className="flex flex-wrap items-center gap-1 text-xs text-mute">
                        <CopyButton text={turn.answer} />
                        {(
                          [
                            [1, 'Good answer', THUMB_UP],
                            [-1, 'Bad answer', THUMB_DOWN],
                          ] as const
                        ).map(([value, label, path]) => (
                          <button
                            key={value}
                            type="button"
                            aria-label={label}
                            aria-pressed={turn.feedback === value}
                            className={`flex h-9 w-9 items-center justify-center rounded-full ${
                              turn.feedback === value ? 'bg-brand-50 text-brand' : 'active:bg-wash'
                            }`}
                            onClick={() => {
                              tapFeedback();
                              void chat.rate(turn, value);
                            }}
                          >
                            <Icon path={path} />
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
                            className="min-h-9 rounded-full border border-line bg-white px-3.5 py-1.5 text-left text-sm active:bg-brand-50 disabled:opacity-45"
                            disabled={!allowed || busy || empty}
                            onClick={() => ask(suggestion)}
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
          <p role="note" className="rounded-2xl bg-bad-50 p-4 text-sm text-bad">
            {OUT_OF_CREDITS}
          </p>
        )}
        <div ref={end} />
      </div>

      <form onSubmit={submit} className="quinn-composer px-3 pt-2">
        <div className="flex items-end gap-2 rounded-[22px] border border-line bg-white py-1 pr-1.5 pl-4 shadow-[0_2px_12px_rgba(15,46,78,0.08)] focus-within:border-brand/60">
          <textarea
            ref={box}
            className="quinn-input max-h-32 min-w-0 flex-1 resize-none overflow-hidden bg-transparent py-2.5 text-base leading-snug outline-none placeholder:text-mute disabled:opacity-60"
            rows={1}
            maxLength={4000}
            aria-label="Your question"
            placeholder="Ask Quinn about your business"
            enterKeyHint="send"
            disabled={!allowed}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                ask(draft);
              }
            }}
          />
          {busy ? (
            <button
              key="stop"
              type="button"
              aria-label="Stop answering"
              onClick={() => {
                tapFeedback();
                chat.stop();
              }}
              className="mb-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-[14px] bg-quinn"
            >
              <span className="block h-3 w-3 rounded-[3px] bg-white" />
            </button>
          ) : (
            <button
              key="send"
              type="submit"
              aria-label="Ask"
              disabled={!allowed || !draft.trim()}
              // Keeps the keyboard up: tapping the button would otherwise take focus from the box.
              onPointerDown={(e) => e.preventDefault()}
              className="mb-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-[14px] bg-brand text-white active:scale-95 disabled:bg-line"
            >
              <Icon path="M12 19V5M6 11l6-6 6 6" />
            </button>
          )}
        </div>
        <p className="mt-1.5 text-center text-[11px] text-mute">Quinn is AI and can make mistakes. It reads your HaulQ data to answer.</p>
      </form>
    </>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      tapFeedback();
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard refused: nothing to show.
    }
  };
  return (
    <button
      type="button"
      aria-label={copied ? 'Copied' : 'Copy answer'}
      className="flex h-9 w-9 items-center justify-center rounded-full active:bg-wash"
      onClick={() => void copy()}
    >
      <Icon path={copied ? 'M5 12.5l4.5 4.5L19 7.5' : 'M9 9h11v11H9zM5 15V4h10'} />
    </button>
  );
}

const THUMB_UP =
  'M7 10v10H4.5A1.5 1.5 0 0 1 3 18.5v-7A1.5 1.5 0 0 1 4.5 10H7zm0 0l3.6-6.3a1.6 1.6 0 0 1 2.9 1.2L12.8 9h5.4a2 2 0 0 1 2 2.4l-1.3 6.8a2.2 2.2 0 0 1-2.2 1.8H7';
const THUMB_DOWN =
  'M17 14V4h2.5A1.5 1.5 0 0 1 21 5.5v7a1.5 1.5 0 0 1-1.5 1.5H17zm0 0l-3.6 6.3a1.6 1.6 0 0 1-2.9-1.2l.7-4.1H5.8a2 2 0 0 1-2-2.4l1.3-6.8A2.2 2.2 0 0 1 7.3 4H17';

function Icon({ path }: { path: string }) {
  return (
    <svg viewBox="0 0 24 24" className="h-[18px] w-[18px]" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={path} />
    </svg>
  );
}
