/**
 * Quinn's full-height bottom sheet: a rounded top under the status bar, a
 * grabber, swipe the header down or tap X or the dimmed edge to close.
 *
 * The keyboard: iOS lays it over the WebView rather than shrinking the page,
 * so the sheet follows the visual viewport while it is up, which keeps the
 * composer sitting on top of the keys.
 */

import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';

/** The visible area while the keyboard covers part of the screen, otherwise null. */
function useKeyboardViewport() {
  const [area, setArea] = useState<{ top: number; height: number } | null>(null);
  useEffect(() => {
    const view = window.visualViewport;
    if (!view) return;
    const read = () => {
      const covered = window.innerHeight - view.height;
      setArea(covered > 120 ? { top: view.offsetTop, height: view.height } : null);
    };
    read();
    view.addEventListener('resize', read);
    view.addEventListener('scroll', read);
    return () => {
      view.removeEventListener('resize', read);
      view.removeEventListener('scroll', read);
    };
  }, []);
  return area;
}

export function QuinnSheet({ onClose, header, children }: { onClose: () => void; header: ReactNode; children: ReactNode }) {
  const keyboard = useKeyboardViewport();
  const panel = useRef<HTMLDivElement>(null);
  const start = useRef<{ y: number; at: number } | null>(null);
  const [drag, setDrag] = useState(0);

  useEffect(() => {
    // Focus the sheet, not the box: the keyboard shouldn't cover the welcome.
    panel.current?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = overflow;
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const down = (e: PointerEvent) => {
    if ((e.target as HTMLElement).closest('button')) return;
    start.current = { y: e.clientY, at: e.timeStamp };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const move = (e: PointerEvent) => {
    if (start.current) setDrag(Math.max(0, e.clientY - start.current.y));
  };
  const up = (e: PointerEvent) => {
    const from = start.current;
    if (!from) return;
    start.current = null;
    const by = e.clientY - from.y;
    const flicked = by > 40 && by / Math.max(1, e.timeStamp - from.at) > 0.6;
    setDrag(0);
    if (by > 130 || flicked) onClose();
  };

  return (
    <div
      className={`fixed inset-x-0 z-50 ${keyboard ? '' : 'inset-y-0'}`}
      style={keyboard ? { top: keyboard.top, height: keyboard.height } : undefined}
      data-keyboard={keyboard ? 'up' : undefined}
    >
      <div aria-hidden data-testid="quinn-backdrop" className="quinn-fade absolute inset-0 bg-black/35" onClick={onClose} />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Ask Quinn"
        tabIndex={-1}
        className="quinn-sheet absolute inset-x-0 top-[calc(env(safe-area-inset-top)+0.5rem)] bottom-0 mx-auto flex max-w-md flex-col overflow-hidden rounded-t-[28px] bg-white outline-none"
        style={drag ? { transform: `translateY(${drag}px)` } : undefined}
      >
        <div
          data-testid="quinn-handle"
          className="touch-none border-b border-line"
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={() => {
            start.current = null;
            setDrag(0);
          }}
        >
          <div aria-hidden className="mx-auto mt-2 h-1.5 w-10 rounded-full bg-line" />
          {header}
        </div>
        {children}
      </div>
    </div>
  );
}
