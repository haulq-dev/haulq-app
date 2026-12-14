/**
 * "Quinn noticed": up to three suggestions, on the Loads screen (with Not now
 * and Dismiss) and as rows at the top of Quinn's welcome. They are worked out
 * by HaulQ's rules, not a model, so showing them sends nothing to anyone and
 * costs nothing.
 *
 * A question puts its text in Quinn's box, unsent. A link goes to the app's
 * own screen for the same thing.
 */

import { useHideQuinnNudge, type QuinnNudge } from '@haulq/client';
import { useNavigate } from '@tanstack/react-router';
import { ErrorNote } from '../ui.tsx';
import { QuinnMascot } from './QuinnMascot.tsx';

/** A suggestion's action: ask Quinn, or open a screen. */
function useNudgeAction(onAsk: (question: string) => void, onNavigate?: () => void) {
  const navigate = useNavigate();
  return (nudge: QuinnNudge) => {
    const a = nudge.action;
    if (a.kind === 'ask') return onAsk(a.question);
    onNavigate?.();
    // Web's Pay takes `?newFor=`; the app has its own screen for a new invoice.
    if (a.to === '/pay') void navigate({ to: '/pay/new', search: { loadId: a.search.newFor } });
    else void navigate({ to: a.to, params: a.params });
  };
}

const quietClass = 'min-h-9 rounded-full px-3 text-xs text-slate active:bg-wash disabled:opacity-50';

export function QuinnNoticed({ nudges, onAsk }: { nudges: QuinnNudge[]; onAsk: (question: string) => void }) {
  const hide = useHideQuinnNudge();
  const act = useNudgeAction(onAsk);
  if (nudges.length === 0) return null;
  return (
    <section aria-label="Quinn noticed" className="rounded-3xl border border-brand-100 bg-gradient-to-br from-brand-50 via-white to-white p-4">
      <header className="mb-3 flex items-center gap-3">
        <QuinnMascot size="sm" mood="attention" />
        <h2 className="text-base">Quinn noticed</h2>
      </header>
      <ErrorNote error={hide.error} />
      <ul className="space-y-2">
        {nudges.map((n) => (
          <li key={n.id} className="rounded-2xl bg-white px-3.5 py-3 text-sm shadow-[0_1px_2px_rgba(15,46,78,0.06)]">
            <p>{n.title}</p>
            <div className="mt-2 flex items-center gap-1">
              <button type="button" className="min-h-9 rounded-full bg-quinn px-3.5 text-xs font-semibold text-white active:opacity-80" onClick={() => act(n)}>
                {n.action.label}
              </button>
              <button type="button" className={`${quietClass} ml-auto`} disabled={hide.isPending} onClick={() => hide.mutate({ id: n.id, verb: 'snooze' })}>
                Not now
              </button>
              <button type="button" className={quietClass} disabled={hide.isPending} onClick={() => hide.mutate({ id: n.id, verb: 'dismiss' })}>
                Dismiss
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function QuinnSuggestionRows({
  nudges,
  onAsk,
  onNavigate,
}: {
  nudges: QuinnNudge[];
  onAsk: (question: string) => void;
  onNavigate: () => void;
}) {
  const act = useNudgeAction(onAsk, onNavigate);
  if (nudges.length === 0) return null;
  return (
    <section aria-label="Quinn noticed" className="quinn-rise space-y-2 pt-2">
      <p className="px-1 text-xs font-medium tracking-wide text-mute uppercase">Quinn noticed</p>
      {nudges.map((n) => (
        <button key={n.id} type="button" className="quinn-row" onClick={() => act(n)}>
          <span className="min-w-0">
            <span className="block">{n.title}</span>
            <span className="mt-0.5 block text-xs font-medium text-brand">{n.action.label}</span>
          </span>
          <span className="shrink-0 text-lg text-mute" aria-hidden>
            ›
          </span>
        </button>
      ))}
    </section>
  );
}
