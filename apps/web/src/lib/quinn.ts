/**
 * Quinn's web client: the balance query and the event stream.
 * The event format is `apps/api/src/quinn/README.md`.
 */

import { isOfficeRole } from '@haulq/client';
import { useQuery } from '@tanstack/react-query';
import { ApiRequestError, authedFetch, request } from './api.ts';
import type { QuinnCardData } from '../components/QuinnCard.tsx';

export interface QuinnBalance {
  available: number;
  /** The size of a month of plan credits, for the low warning. */
  planCredits: number;
  /** When plan credits next refresh, if known. */
  refreshesAt: string | null;
}

export const QUINN_BALANCE_KEY = ['quinn', 'balance'] as const;

/**
 * The balance, which doubles as "is Quinn on": with `QUINN_ENABLED` off the
 * route doesn't exist, so there is no data and nothing about Quinn shows.
 */
export function useQuinnBalance({ role, active }: { role: string | undefined; active: boolean }) {
  return useQuery({
    queryKey: QUINN_BALANCE_KEY,
    queryFn: () => request<QuinnBalance>('/v1/quinn/balance'),
    enabled: active && isOfficeRole(role),
    retry: false,
  });
}

export type QuinnEvent =
  | { type: 'conversation'; conversationId: string }
  | { type: 'text'; delta: string }
  | { type: 'tool_status'; toolUseId: string; label: string; state: 'running' | 'done' | 'error' }
  | { type: 'done'; messageId: string; credits: number; creditsAvailable: number }
  | { type: 'card'; toolUseId: string; card: QuinnCardData }
  | { type: 'followups'; suggestions: string[] }
  | { type: 'error'; code: 'insufficient_credits' | 'daily_limit' | 'quinn_unavailable'; explanation: string };

/** One SSE frame, or null for a comment or a frame this can't read. */
function parseFrame(frame: string): QuinnEvent | null {
  const type = /^event: ?(.+)$/m.exec(frame)?.[1]?.trim();
  const data = /^data: ?(.+)$/m.exec(frame)?.[1];
  if (!type || !data) return null;
  try {
    return { ...JSON.parse(data), type } as QuinnEvent;
  } catch {
    return null;
  }
}

/**
 * Ask a question and hand each event to `onEvent` as it arrives. Resolves
 * when the stream ends. A refusal before the stream opens throws
 * `ApiRequestError`, like any other request.
 */
export async function askQuinnStream(
  body: { question: string; conversationId: string | null },
  onEvent: (event: QuinnEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await authedFetch('/v1/quinn/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify(body),
    signal: signal ?? null,
  });
  if (!res.ok || !res.body) {
    throw new ApiRequestError(res.status, await res.json().catch(() => ({})));
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split('\n\n');
    buffer = frames.pop() ?? '';
    for (const frame of frames) {
      const event = parseFrame(frame);
      if (event) onEvent(event);
    }
  }
}

/**
 * Opening the side panel from elsewhere (a Today suggestion). The floating
 * button listens while it is mounted; with nothing listening, `openQuinnPanel`
 * returns false and the caller falls back to the `/quinn` page.
 */
const panelOpeners = new Set<(draft: string) => void>();

export function openQuinnPanel(draft = ''): boolean {
  if (panelOpeners.size === 0) return false;
  for (const open of panelOpeners) open(draft);
  return true;
}

export function onOpenQuinnPanel(open: (draft: string) => void): () => void {
  panelOpeners.add(open);
  return () => {
    panelOpeners.delete(open);
  };
}
