/**
 * "Quinn noticed": up to three suggestions on Today. QUINN_BUILD_PLAN.md 1.6.
 *
 * Free to show, so there is nothing about credits or buying them here, ever.
 *
 * ---------------------------------------------------------------------------
 * The contract with the Quinn screen (1.5)
 * ---------------------------------------------------------------------------
 *
 * A question action opens the Quinn side panel with the question in the box,
 * **unsent**: sending costs credits. Where the panel isn't there, it links to
 * `/quinn?q=<question>`, and that screen does the same with the `q` param, so a
 * URL (which anyone can write) can never spend them.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { request, type QuinnNudge } from '../lib/api.ts';
import { openQuinnPanel } from '../lib/quinn.ts';
import { QuinnMascot } from './QuinnMascot.tsx';
import { ErrorNote } from './ui.tsx';

const KEY = ['quinn', 'nudges'];

/** Empty when Quinn is off (the route 404s) or nothing needs saying. */
export function useQuinnNudges(enabled: boolean): QuinnNudge[] {
  const query = useQuery({
    queryKey: KEY,
    queryFn: () => request<{ items: QuinnNudge[] }>('/v1/quinn/nudges'),
    enabled,
    retry: false,
  });
  return query.data?.items ?? [];
}

/** Where a suggestion goes. `/quinn` is registered by 1.5's screen, so it isn't in the typed route tree here. */
function nudgeTarget(a: QuinnNudge['action']) {
  const target =
    a.kind === 'ask'
      ? { to: '/quinn', search: { q: a.question } }
      : a.to === '/pay'
        ? { to: a.to, search: a.search }
        : { to: a.to, params: a.params };
  return target as unknown as { to: '/' };
}

const actionClass =
  'inline-flex items-center rounded-full bg-ink px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-ink-900';
const quietClass =
  'rounded-full px-3 py-1.5 text-xs text-slate transition hover:bg-ink/5 hover:text-ink disabled:opacity-50';

function Action({ nudge }: { nudge: QuinnNudge }) {
  const a = nudge.action;
  return (
    <Link
      {...nudgeTarget(a)}
      className={actionClass}
      onClick={(e: { preventDefault(): void }) => {
        if (a.kind === 'ask' && openQuinnPanel(a.question)) e.preventDefault();
      }}
    >
      {a.label}
    </Link>
  );
}

export function QuinnNudges({ nudges }: { nudges: QuinnNudge[] }) {
  const queryClient = useQueryClient();
  const hide = useMutation({
    mutationFn: ({ id, verb }: { id: string; verb: 'dismiss' | 'snooze' }) =>
      request(`/v1/quinn/nudges/${id}/${verb}`, { method: 'POST' }),
    // Refetch, so the next suggestion in line takes the empty place.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: KEY }),
  });

  if (nudges.length === 0) return null;
  return (
    <section
      aria-label="Quinn noticed"
      className="quinn-scope rounded-3xl border border-brand-100 bg-gradient-to-br from-brand-50 via-white to-white p-5 shadow-[0_1px_3px_rgba(15,46,78,0.05)]"
    >
      <header className="mb-3 flex items-center gap-3">
        <QuinnMascot size="sm" mood="attention" />
        <h2 className="text-lg">Quinn noticed</h2>
      </header>
      <ErrorNote error={hide.error} />
      <ul className="space-y-2">
        {nudges.map((n) => (
          <li
            key={n.id}
            className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-white/80 px-4 py-3 text-sm shadow-[0_1px_2px_rgba(15,46,78,0.05)]"
          >
            <span className="min-w-0 text-ink">{n.title}</span>
            <span className="flex shrink-0 items-center gap-1">
              <Action nudge={n} />
              <button
                type="button"
                className={quietClass}
                disabled={hide.isPending}
                onClick={() => hide.mutate({ id: n.id, verb: 'snooze' })}
              >
                Not now
              </button>
              <button
                type="button"
                className={quietClass}
                disabled={hide.isPending}
                onClick={() => hide.mutate({ id: n.id, verb: 'dismiss' })}
              >
                Dismiss
              </button>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

const rowClass =
  'group flex w-full items-center justify-between gap-3 rounded-2xl border border-line/80 bg-white px-4 py-3 text-left text-sm text-ink shadow-[0_1px_2px_rgba(15,46,78,0.05)] transition hover:-translate-y-px hover:border-brand/40 hover:shadow-md active:translate-y-0';

function RowBody({ nudge }: { nudge: QuinnNudge }) {
  return (
    <>
      <span className="min-w-0">
        <span className="block">{nudge.title}</span>
        <span className="mt-0.5 block text-xs font-medium text-brand">{nudge.action.label}</span>
      </span>
      <svg
        viewBox="0 0 24 24"
        className="h-4 w-4 shrink-0 text-mute transition group-hover:translate-x-0.5 group-hover:text-brand"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
      >
        <path d="M9 6l6 6-6 6" />
      </svg>
    </>
  );
}

/**
 * The same suggestions as tappable rows, for the top of Quinn's welcome. A
 * question puts its text in the box (`onAsk`), unsent, like the card does;
 * a link goes to its screen and `onNavigate` lets the panel step aside.
 */
export function QuinnSuggestionRows({
  nudges,
  onAsk,
  onNavigate,
}: {
  nudges: QuinnNudge[];
  onAsk: (question: string) => void;
  onNavigate?: (() => void) | undefined;
}) {
  if (nudges.length === 0) return null;
  return (
    <section aria-label="Quinn noticed" className="quinn-rise space-y-2 pt-2">
      <p className="px-1 text-xs font-medium tracking-wide text-mute uppercase">Quinn noticed</p>
      {nudges.map((n) =>
        n.action.kind === 'ask' ? (
          <button key={n.id} type="button" className={rowClass} onClick={() => onAsk((n.action as { question: string }).question)}>
            <RowBody nudge={n} />
          </button>
        ) : (
          <Link key={n.id} {...nudgeTarget(n.action)} className={rowClass} onClick={onNavigate}>
            <RowBody nudge={n} />
          </Link>
        ),
      )}
    </section>
  );
}
