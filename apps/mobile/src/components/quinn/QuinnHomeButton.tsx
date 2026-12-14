/**
 * Quinn's button on the Loads screen, the app's home: one tap to ask, or to
 * see what Quinn noticed, with a count.
 */

import { QuinnMascot } from './QuinnMascot.tsx';

export function QuinnHomeButton({ count, onOpen }: { count: number; onOpen: () => void }) {
  const label = count > 0 ? `Quinn has ${count} ${count === 1 ? 'suggestion' : 'suggestions'}` : 'Open Quinn';
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onOpen}
      className="relative flex shrink-0 rounded-full bg-white p-1.5 shadow-[0_1px_3px_rgba(15,46,78,0.12)] active:scale-95"
    >
      <QuinnMascot size="sm" />
      {count > 0 && (
        <span
          data-testid="quinn-count"
          className="num absolute -top-1 -right-1 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-brand px-1 text-[11px] leading-none font-semibold text-white ring-2 ring-white"
        >
          {count > 9 ? '9+' : count}
        </span>
      )}
    </button>
  );
}
