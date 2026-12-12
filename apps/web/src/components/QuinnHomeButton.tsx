/**
 * Quinn's button in the Today header: one tap to start a chat, or to see
 * what Quinn noticed. It opens the same side panel as the floating button
 * (`openQuinnPanel`), whose welcome lists the suggestions. With suggestions,
 * a count badge sits on the mascot. The caller decides whether Quinn is on.
 */

import { openQuinnPanel } from '../lib/quinn.ts';
import { QuinnMascot } from './QuinnMascot.tsx';

export function QuinnHomeButton({ count }: { count: number }) {
  const label = count > 0 ? `Quinn has ${count} ${count === 1 ? 'suggestion' : 'suggestions'}` : 'Ask Quinn';
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={() => openQuinnPanel()}
      className="quinn-scope group relative flex shrink-0 items-center gap-2.5 rounded-full border border-ink/10 bg-white py-1 pr-1 pl-1 shadow-[0_1px_3px_rgba(15,46,78,0.08)] transition hover:border-brand/40 hover:shadow-md active:scale-[0.98] sm:pr-4"
    >
      <span className="relative">
        <QuinnMascot size="md" />
        {count > 0 && (
          <span
            data-testid="quinn-count"
            className="num absolute -top-1 -right-1 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-brand px-1 text-[11px] leading-none font-semibold text-white ring-2 ring-white"
          >
            {count > 9 ? '9+' : count}
          </span>
        )}
      </span>
      <span className="hidden text-sm font-medium text-ink sm:inline" aria-hidden>
        {count > 0 ? `${count} ${count === 1 ? 'suggestion' : 'suggestions'}` : 'Ask Quinn'}
      </span>
    </button>
  );
}
