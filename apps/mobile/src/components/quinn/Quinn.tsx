/**
 * Quinn in the app: who sees it, the floating button, the sheet, and a way
 * for a screen to open it (`useQuinn`).
 *
 * The gate is web's: Quinn is on for this account (the balance call succeeds)
 * and the role is an office one. `useQuinnBalance` doesn't even ask for a
 * driver. Where it isn't, this renders the screens and nothing of Quinn.
 */

import {
  isSubscriptionActive,
  useQuinnBalance,
  useQuinnConversation,
  useQuinnNudges,
  type QuinnBalance,
  type QuinnNudge,
} from '@haulq/client';
import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { openQuinnStream, useAiConsent } from '../../lib/quinn.ts';
import { useOrgs, useSession } from '../AuthGate.tsx';
import { QuinnChat } from './QuinnChat.tsx';
import { QuinnConsent } from './QuinnConsent.tsx';
import { QuinnMascot } from './QuinnMascot.tsx';
import { QuinnSheet } from './QuinnSheet.tsx';

interface QuinnApi {
  nudges: QuinnNudge[];
  /** Opens the sheet. A draft goes in the box, never sent: sending costs credits. */
  open: (draft?: string) => void;
}

/** `null` where Quinn isn't available. */
const QuinnContext = createContext<QuinnApi | null>(null);

export function useQuinn(): QuinnApi | null {
  return useContext(QuinnContext);
}

export function QuinnProvider({ children }: { children: ReactNode }) {
  const session = useSession();
  const orgs = useOrgs();
  const org = orgs.data?.items.find((o) => o.id === session?.orgId);
  const balance = useQuinnBalance({ role: org?.role, active: isSubscriptionActive(org?.status) });

  // Keyed by carrier, so switching accounts starts a new conversation. The
  // screens sit in the same place in the tree either way (`QuinnHost`
  // renders them first), so they aren't remounted when the balance arrives.
  return (
    <QuinnHost key={org?.id ?? 'none'} balance={balance.data ?? null}>
      {children}
    </QuinnHost>
  );
}

function QuinnHost({ balance, children }: { balance: QuinnBalance | null; children: ReactNode }) {
  const chat = useQuinnConversation(openQuinnStream);
  const nudges = useQuinnNudges(balance !== null);
  const consent = useAiConsent();
  const [isOpen, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [reviewing, setReviewing] = useState(false);

  const open = useCallback((text?: string) => {
    if (text) setDraft(text.slice(0, 500));
    setOpen(true);
  }, []);
  const close = useCallback(() => {
    setOpen(false);
    setReviewing(false);
  }, []);

  const mood = chat.mood !== 'ready' ? chat.mood : nudges.length > 0 ? 'attention' : 'ready';
  const count = nudges.length;
  const label = count > 0 ? `Ask Quinn, ${count} ${count === 1 ? 'suggestion' : 'suggestions'}` : 'Ask Quinn';
  // Asked once, on the first visit; after that only when they ask to see it again.
  const asking = consent === null || reviewing;

  return (
    <QuinnContext.Provider value={balance ? { nudges, open } : null}>
      {children}
      {balance && (
        <>
          {/* Room under the last card, so the floating button never hides it. */}
          <div aria-hidden className="h-20" />
          {!isOpen && (
            <button
              type="button"
              aria-label={label}
              aria-haspopup="dialog"
              onClick={() => open()}
              className="quinn-fab fixed right-4 z-10 flex items-center justify-center rounded-full bg-white p-1.5 active:scale-95"
            >
              <QuinnMascot size="lg" mood={mood} />
            </button>
          )}
          {isOpen && (
            <QuinnSheet
              onClose={close}
              header={
                <header className="flex items-center gap-3 px-4 pt-1 pb-3">
                  <QuinnMascot size="md" mood={chat.mood} />
                  <div className="min-w-0">
                    <h2 className="text-xl leading-tight text-quinn">Quinn</h2>
                    <p className="num truncate text-xs text-mute">{balance.available.toLocaleString('en-US')} credits</p>
                  </div>
                  <div className="ml-auto flex shrink-0 items-center gap-1">
                    {chat.turns.length > 0 && !asking && (
                      <button
                        type="button"
                        className="min-h-10 rounded-full px-3 text-sm font-semibold text-brand active:bg-wash"
                        onClick={() => {
                          chat.newChat();
                          setDraft('');
                        }}
                      >
                        New chat
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label="Close Quinn"
                      className="flex h-10 w-10 items-center justify-center rounded-full bg-wash text-slate active:opacity-70"
                      onClick={close}
                    >
                      <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden>
                        <path d="M6 6l12 12M18 6L6 18" />
                      </svg>
                    </button>
                  </div>
                </header>
              }
            >
              {asking ? (
                <QuinnConsent onChosen={() => setReviewing(false)} />
              ) : (
                <QuinnChat
                  chat={chat}
                  balance={balance}
                  nudges={nudges}
                  consent={consent}
                  draft={draft}
                  setDraft={setDraft}
                  onReviewConsent={() => setReviewing(true)}
                  onNavigate={close}
                />
              )}
            </QuinnSheet>
          )}
        </>
      )}
    </QuinnContext.Provider>
  );
}
