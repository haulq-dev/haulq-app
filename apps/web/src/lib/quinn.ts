/**
 * Quinn's web client: how the answer stream is opened, and opening the side
 * panel. The shapes, hooks and conversation are shared with the iPhone app
 * (`@haulq/client`, `quinn.ts` and `quinn-react.ts`).
 */

import { authedFetch } from './api.ts';

export function openQuinnStream(body: string, signal: AbortSignal): Promise<Response> {
  return authedFetch('/v1/quinn/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body,
    signal,
  });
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
