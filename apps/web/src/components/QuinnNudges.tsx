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
import { QuinnOrb } from './QuinnOrb.tsx';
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

const actionClass =
  'inline-flex items-center rounded-full bg-ink px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-ink-900';
const quietClass =
  'rounded-full px-3 py-1.5 text-xs text-slate transition hover:bg-ink/5 hover:text-ink disabled:opacity-50';

function Action({ nudge }: { nudge: QuinnNudge }) {
  const a = nudge.action;
  // `/quinn` is registered by 1.5's screen, so it isn't in the typed route tree here.
  const target =
    a.kind === 'ask'
      ? { to: '/quinn', search: { q: a.question } }
      : a.to === '/pay'
        ? { to: a.to, search: a.search }
        : { to: a.to, params: a.params };
  return (
    <Link
      {...(target as unknown as { to: '/' })}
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
        <QuinnOrb size="sm" />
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
