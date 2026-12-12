/**
 * The floating Quinn button, bottom right on every screen, and the side panel
 * it opens. Shell renders it only where the nav would show Quinn: an office
 * role on an active account with Quinn switched on.
 *
 * The panel mounts on first open and then stays mounted, hidden, so the
 * conversation survives closing it and moving between screens. An answer
 * still streaming keeps streaming while it is closed. On a wide screen it
 * floats as a rounded card beside the page; on a phone it fills the screen.
 *
 * A Today suggestion opens it too (`openQuinnPanel`), with its question in
 * the box, unsent.
 */

import { useEffect, useState } from 'react';
import { onOpenQuinnPanel } from '../lib/quinn.ts';
import { QuinnChat } from './QuinnChat.tsx';
import { QuinnSpark } from './QuinnOrb.tsx';

export function QuinnLauncher() {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [prefill, setPrefill] = useState<{ text: string; n: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  useEffect(
    () =>
      onOpenQuinnPanel((draft) => {
        setMounted(true);
        setOpen(true);
        if (draft) setPrefill((p) => ({ text: draft, n: (p?.n ?? 0) + 1 }));
      }),
    [],
  );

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
          className="quinn-scope quinn-orb quinn-rise fixed right-5 bottom-5 z-40 h-14 w-14 transition hover:scale-105 active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ink"
        >
          <QuinnSpark className="h-7 w-7" />
        </button>
      )}
      {mounted && (
        <aside
          id="hq-quinn-panel"
          role="dialog"
          aria-label="Ask Quinn"
          hidden={!open}
          className="quinn-scope quinn-panel-in fixed inset-0 z-50 overflow-hidden bg-white sm:inset-auto sm:top-4 sm:right-4 sm:bottom-4 sm:w-[26rem] sm:rounded-[28px] sm:border sm:border-ink/5 sm:bg-white/90 sm:shadow-[0_24px_80px_-12px_rgba(15,46,78,0.35)] sm:backdrop-blur-2xl"
        >
          <QuinnChat variant="panel" open={open} prefill={prefill} onClose={() => setOpen(false)} />
        </aside>
      )}
    </>
  );
}
