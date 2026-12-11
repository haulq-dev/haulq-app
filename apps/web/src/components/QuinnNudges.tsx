/**
 * "Quinn noticed": up to three suggestions on Today. QUINN_BUILD_PLAN.md 1.6.
 *
 * Free to show, so there is nothing about credits or buying them here, ever.
 *
 * ---------------------------------------------------------------------------
 * The contract with the Quinn screen (1.5)
 * ---------------------------------------------------------------------------
 *
 * A question action links to `/quinn?q=<question>`. The Quinn screen reads the
 * `q` search param and **puts it in the input box without sending it**: sending
 * costs credits, and a URL (which anyone can write) must not spend them.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { request, type QuinnNudge } from '../lib/api.ts';
import { Card, ErrorNote } from './ui.tsx';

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

const actionClass = 'hq-btn hq-btn-primary text-xs';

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
    <Link {...(target as unknown as { to: '/' })} className={actionClass}>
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
    <Card title="Quinn noticed">
      <ErrorNote error={hide.error} />
      <ul className="divide-y divide-line">
        {nudges.map((n) => (
          <li key={n.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-sm">
            <span className="min-w-0">{n.title}</span>
            <span className="flex shrink-0 items-center gap-2">
              <Action nudge={n} />
              <button
                type="button"
                className="hq-btn hq-btn-ghost text-xs"
                disabled={hide.isPending}
                onClick={() => hide.mutate({ id: n.id, verb: 'snooze' })}
              >
                Not now
              </button>
              <button
                type="button"
                className="hq-btn hq-btn-ghost text-xs"
                disabled={hide.isPending}
                onClick={() => hide.mutate({ id: n.id, verb: 'dismiss' })}
              >
                Dismiss
              </button>
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}
