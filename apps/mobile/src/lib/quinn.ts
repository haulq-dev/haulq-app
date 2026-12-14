/**
 * The parts of Quinn that are only the app's: how the answer stream is opened,
 * and the person's choice about sending data to the AI provider. Everything
 * else is shared with web in `@haulq/client` (`quinn.ts`, `quinn-react.ts`).
 */

import { useSyncExternalStore } from 'react';
import { authedFetch } from './api.ts';

/**
 * `capacitor.config.ts` turns on `CapacitorHttp`, which replaces `fetch` with
 * native networking. That hands back a whole response at once and ignores an
 * abort signal, so an answer could neither stream nor be stopped. Capacitor
 * keeps the WebView's own `fetch` as `CapacitorWebFetch`; this one request
 * uses it, and the API allows the app's origin for it (`server.ts`, CORS).
 * In the browser during development there is no Capacitor `fetch` to skip.
 */
function webViewFetch(): typeof fetch {
  const native = (window as { CapacitorWebFetch?: typeof fetch }).CapacitorWebFetch;
  return native ? native.bind(window) : fetch.bind(window);
}

export function openQuinnStream(body: string, signal: AbortSignal): Promise<Response> {
  return authedFetch(
    '/v1/quinn/messages',
    { method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' }, body, signal },
    webViewFetch(),
  );
}

// ---------------------------------------------------------------------------
// AI data consent (Apple Guideline 5.1.2(i))
// ---------------------------------------------------------------------------

/** `null` until the person has chosen. */
export type AiConsent = 'allowed' | 'declined' | null;

/** Change the version if what `QuinnConsent.tsx` says is sent changes, so people are asked again. */
export const AI_CONSENT_KEY = 'haulq.quinn.aiConsent.v1';

const CHANGED = 'haulq:quinn-consent';

/** Used when storage is unavailable: the choice then lasts until the app is closed. */
let unsaved: AiConsent = null;

export function readAiConsent(): AiConsent {
  try {
    const value = localStorage.getItem(AI_CONSENT_KEY);
    return value === 'allowed' || value === 'declined' ? value : null;
  } catch {
    return unsaved;
  }
}

export function writeAiConsent(choice: Exclude<AiConsent, null>): void {
  unsaved = choice;
  try {
    localStorage.setItem(AI_CONSENT_KEY, choice);
  } catch {
    // See `unsaved`.
  }
  window.dispatchEvent(new Event(CHANGED));
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener(CHANGED, onChange);
  return () => window.removeEventListener(CHANGED, onChange);
}

export function useAiConsent(): AiConsent {
  return useSyncExternalStore(subscribe, readAiConsent);
}
