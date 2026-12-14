/**
 * Quinn's React hooks, shared by web and the iPhone app: the balance (which
 * doubles as "is Quinn on"), the suggestions, and one conversation.
 *
 * Each app supplies only what differs: how to open the answer stream (web has
 * one way to get a token and reach the API, the app another) and what the
 * screen looks like.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isOfficeRole } from './access.ts';
import { ApiRequestError } from './client.ts';
import {
  applyQuinnEvent,
  newQuinnTurn,
  readQuinnStream,
  type QuinnBalance,
  type QuinnNudge,
  type QuinnTurn,
} from './quinn.ts';
import { useApiClient } from './react.ts';

export type QuinnMood = 'ready' | 'thinking' | 'done' | 'attention';

export const QUINN_BALANCE_KEY = ['quinn', 'balance'] as const;
export const QUINN_NUDGES_KEY = ['quinn', 'nudges'] as const;

/**
 * The balance, which doubles as "is Quinn on": with Quinn off for this account
 * the route isn't there, so there is no data and nothing about Quinn shows.
 * Only office roles ask, so a driver never sees Quinn.
 */
export function useQuinnBalance({ role, active }: { role: string | undefined; active: boolean }) {
  const { request } = useApiClient();
  return useQuery({
    queryKey: QUINN_BALANCE_KEY,
    queryFn: () => request<QuinnBalance>('/v1/quinn/balance'),
    enabled: active && isOfficeRole(role),
    retry: false,
  });
}

/** Empty when Quinn is off or nothing needs saying. Free: rules, not a model. */
export function useQuinnNudges(enabled: boolean): QuinnNudge[] {
  const { request } = useApiClient();
  const query = useQuery({
    queryKey: QUINN_NUDGES_KEY,
    queryFn: () => request<{ items: QuinnNudge[] }>('/v1/quinn/nudges'),
    enabled,
    retry: false,
  });
  return query.data?.items ?? [];
}

export function useHideQuinnNudge() {
  const { request } = useApiClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, verb }: { id: string; verb: 'dismiss' | 'snooze' }) =>
      request(`/v1/quinn/nudges/${id}/${verb}`, { method: 'POST' }),
    // Refetch, so the next suggestion in line takes the empty place.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: QUINN_NUDGES_KEY }),
  });
}

/** POST the question and return the response with its event stream still open. */
export type OpenQuinnStream = (body: string, signal: AbortSignal) => Promise<Response>;

const DROPPED = 'The connection dropped before Quinn finished. Ask again.';

/**
 * One conversation: its turns, asking, stopping, rating and starting over.
 * The conversation lives as long as the component that holds it.
 */
export function useQuinnConversation(openStream: OpenQuinnStream) {
  const { request } = useApiClient();
  const queryClient = useQueryClient();
  const [turns, setTurns] = useState<QuinnTurn[]>([]);
  const [busy, setBusy] = useState(false);
  const [outOfCredits, setOutOfCredits] = useState(false);
  const [feedbackError, setFeedbackError] = useState<unknown>(null);
  const [justDone, setJustDone] = useState(false);
  const conversationId = useRef<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const nextKey = useRef(0);
  const wasBusy = useRef(false);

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

  // Leaving mid-answer drops the stream, which charges nothing.
  useEffect(() => () => abort.current?.abort(), []);

  const update = (key: number, change: (turn: QuinnTurn) => QuinnTurn) =>
    setTurns((all) => all.map((t) => (t.key === key ? change(t) : t)));

  const ask = async (text: string) => {
    const question = text.trim();
    if (!question || busy) return;
    const key = nextKey.current++;
    setBusy(true);
    setTurns((all) => [...all, newQuinnTurn(key, question)]);
    const controller = new AbortController();
    abort.current = controller;
    let finished = false;
    try {
      const res = await openStream(
        JSON.stringify({ question, conversationId: conversationId.current }),
        controller.signal,
      );
      if (!res.ok || !res.body) {
        throw new ApiRequestError(res.status, await res.json().catch(() => ({})));
      }
      await readQuinnStream(res.body, (event) => {
        if (controller.signal.aborted) return;
        if (event.type === 'conversation') conversationId.current = event.conversationId;
        if (event.type === 'done') {
          finished = true;
          setOutOfCredits(false);
        }
        if (event.type === 'error') {
          finished = true;
          if (event.code === 'insufficient_credits') setOutOfCredits(true);
        }
        update(key, (t) => applyQuinnEvent(t, event));
      });
      if (!finished && !controller.signal.aborted) {
        update(key, (t) => ({ ...t, pending: false, tools: {}, error: DROPPED }));
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      const explanation = err instanceof Error ? err.message : 'Something went wrong. Please try again.';
      const errorCode = err instanceof ApiRequestError ? err.code : null;
      update(key, (t) => ({ ...t, pending: false, tools: {}, error: explanation, errorCode }));
    } finally {
      // A newer question owns `busy` now if this one was stopped.
      if (abort.current === controller) setBusy(false);
      void queryClient.invalidateQueries({ queryKey: QUINN_BALANCE_KEY });
    }
  };

  const rate = async (turn: QuinnTurn, value: 1 | -1) => {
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

  /**
   * Stops the answer being written. Like leaving mid-answer, it charges
   * nothing. The balance is read again shortly after: the server lets go of
   * the question's held credits only once it sees the stream is gone.
   */
  const stop = useCallback(() => {
    abort.current?.abort();
    setBusy(false);
    setTimeout(() => void queryClient.invalidateQueries({ queryKey: QUINN_BALANCE_KEY }), 2000);
    setTurns((all) =>
      all.map((t) => (t.pending ? { ...t, pending: false, tools: {}, error: t.answer ? null : 'Stopped.' } : t)),
    );
  }, [queryClient]);

  /** Drops a running answer, which charges nothing. */
  const newChat = () => {
    abort.current?.abort();
    conversationId.current = null;
    setTurns([]);
    setBusy(false);
    setOutOfCredits(false);
  };

  return { turns, busy, mood, outOfCredits, feedbackError, ask, stop, rate, newChat };
}
