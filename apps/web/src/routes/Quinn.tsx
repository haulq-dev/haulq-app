/**
 * The full-screen Ask Quinn page, `/quinn`. The conversation itself is
 * `QuinnChat`, shared with the side panel the floating button opens.
 */

import { useState } from 'react';
import { QuinnChat } from '../components/QuinnChat.tsx';
import { useDocumentTitle } from '../components/ui.tsx';

/**
 * A nudge links here as `/quinn?q=<question>` (1.6). Prefill the box but never
 * send: sending costs credits, and anyone can write a link.
 */
function questionFromUrl(): string {
  try {
    let q = new URLSearchParams(window.location.search).get('q') ?? '';
    // The router JSON-quotes a value that would otherwise parse as JSON (e.g. "1042").
    if (q.startsWith('"')) q = String(JSON.parse(q));
    return q.slice(0, 500);
  } catch {
    return '';
  }
}

export function QuinnScreen() {
  useDocumentTitle('Quinn');
  const [initialDraft] = useState(questionFromUrl);
  return <QuinnChat variant="page" initialDraft={initialDraft} />;
}
