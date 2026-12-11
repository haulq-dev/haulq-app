/**
 * The floating Quinn button, bottom left on every screen, and the side panel
 * it opens. Shell renders it only where the nav would show Quinn: an office
 * role on an active account with Quinn switched on.
 *
 * The panel mounts on first open and then stays mounted, hidden, so the
 * conversation survives closing it and moving between screens. An answer
 * still streaming keeps streaming while it is closed.
 */

import { useEffect, useState } from 'react';
import { QuinnChat } from './QuinnChat.tsx';

export function QuinnLauncher() {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const show = () => {
    setMounted(true);
    setOpen(true);
  };

  return (
    <>
      {!open && (
        <button
          type="button"
          aria-label="Ask Quinn"
          title="Ask Quinn"
          aria-expanded={false}
          aria-controls="hq-quinn-panel"
          onClick={show}
          className="fixed bottom-5 left-5 z-40 flex h-14 w-14 items-center justify-center rounded-full bg-brand text-white shadow-lg transition hover:bg-brand-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
        >
          <QuinnIcon />
        </button>
      )}
      {mounted && (
        <aside
          id="hq-quinn-panel"
          role="dialog"
          aria-label="Ask Quinn"
          hidden={!open}
          className="fixed inset-y-0 left-0 z-50 w-full border-r border-line bg-white shadow-2xl sm:w-[26rem]"
        >
          <QuinnChat variant="panel" open={open} onClose={() => setOpen(false)} />
        </aside>
      )}
    </>
  );
}

/** A speech bubble with a spark: "ask the assistant". */
function QuinnIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-7 w-7" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden>
      <path strokeLinejoin="round" d="M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9a1.5 1.5 0 0 1-1.5 1.5H10l-4.5 4v-4h0A1.5 1.5 0 0 1 4 14.5z" />
      <path fill="currentColor" stroke="none" d="M12 6.8l.9 2.3 2.3.9-2.3.9-.9 2.3-.9-2.3-2.3-.9 2.3-.9z" />
    </svg>
  );
}
