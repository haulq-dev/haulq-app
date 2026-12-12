/**
 * Quinn's mark: a warm gradient orb with a spark. Used on the floating button,
 * the panel header, beside each answer and on Today's suggestions, so Quinn
 * reads as one character wherever it shows up. Styles: `.quinn-orb` in styles.css.
 */

const SIZES = {
  xs: 'h-6 w-6',
  sm: 'h-7 w-7',
  md: 'h-9 w-9',
  lg: 'h-14 w-14',
  xl: 'h-16 w-16',
} as const;

const SPARK = { xs: 'h-3 w-3', sm: 'h-3.5 w-3.5', md: 'h-4.5 w-4.5', lg: 'h-7 w-7', xl: 'h-8 w-8' } as const;

export function QuinnOrb({
  size = 'md',
  breathe = false,
  className = '',
}: {
  size?: keyof typeof SIZES;
  breathe?: boolean;
  className?: string;
}) {
  return (
    <span aria-hidden className={`quinn-orb shrink-0 ${SIZES[size]} ${breathe ? 'quinn-breathe' : ''} ${className}`}>
      <QuinnSpark className={SPARK[size]} />
    </span>
  );
}

/** A four-point spark with a small companion. */
export function QuinnSpark({ className = '' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
      <path d="M11 3.5c.5 3.6 2.4 5.6 6 6.1-3.6.5-5.5 2.5-6 6.1-.5-3.6-2.4-5.6-6-6.1 3.6-.5 5.5-2.5 6-6.1z" />
      <path d="M18 14.5c.25 1.6 1.05 2.45 2.6 2.7-1.55.25-2.35 1.1-2.6 2.7-.25-1.6-1.05-2.45-2.6-2.7 1.55-.25 2.35-1.1 2.6-2.7z" opacity=".85" />
    </svg>
  );
}
