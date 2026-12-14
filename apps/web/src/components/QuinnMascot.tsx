/**
 * Quinn's face: a navy circle with a soft highlight, two tall eyes, a small
 * smile and an orange slash at the bottom right, like the tail of a Q. It is
 * used on the floating button, the panel header, beside each answer, on the
 * Today button and on the "Quinn noticed" card, so Quinn reads as one
 * character everywhere. Styles and motion: `.quinn-mascot` in styles.css.
 *
 * Four moods:
 *   ready      the plain face
 *   thinking   eyes glance up and to the side, three orange dots rise (animated)
 *   done       happy closed eyes and a check
 *   attention  an orange dot badge: Quinn has something to show
 */

import { useId } from 'react';

export type QuinnMood = 'ready' | 'thinking' | 'done' | 'attention';

const SIZES = {
  /** Inline with text, e.g. the nav. */
  xxs: 'h-[18px] w-[18px]',
  xs: 'h-6 w-6',
  sm: 'h-8 w-8',
  md: 'h-10 w-10',
  lg: 'h-14 w-14',
  xl: 'h-20 w-20',
} as const;

export type QuinnMascotSize = keyof typeof SIZES;

const INK = '#123a63';
const BRAND = '#ff6800';
const FACE = '#fffaf5';

export function QuinnMascot({
  size = 'md',
  mood = 'ready',
  className = '',
}: {
  size?: QuinnMascotSize;
  mood?: QuinnMood;
  className?: string;
}) {
  const id = useId().replace(/:/g, '');
  const light = `${id}-light`;
  return (
    <svg
      viewBox="0 0 100 100"
      aria-hidden
      data-quinn-mood={mood}
      className={`quinn-mascot shrink-0 overflow-visible ${SIZES[size]} ${className}`}
    >
      <defs>
        <radialGradient id={light} cx="0.3" cy="0.2" r="0.75">
          <stop offset="0" stopColor="#fff" stopOpacity="0.26" />
          <stop offset="0.55" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
      </defs>

      <circle cx="47" cy="47" r="43" fill={INK} />
      <circle cx="47" cy="47" r="43" fill={`url(#${light})`} />

      {mood === 'done' ? (
        <g fill="none" stroke={FACE} strokeWidth="3.4" strokeLinecap="round">
          <path d="M26 46 Q31.5 38 37 46" />
          <path d="M57 46 Q62.5 38 68 46" />
        </g>
      ) : (
        <g className={mood === 'thinking' ? 'quinn-eyes-think' : ''} fill={FACE}>
          <rect x="25" y="32" width="13" height="24" rx="6.5" />
          <rect x="56.5" y="32" width="13" height="24" rx="6.5" />
        </g>
      )}

      {mood === 'thinking' ? (
        <path d="M40 65.5 Q47 62 54 65.5" fill="none" stroke={FACE} strokeWidth="3" strokeLinecap="round" />
      ) : (
        <path
          d={mood === 'done' ? 'M37 60 Q47 71 57 60' : 'M38.8 61.5 Q47 68.5 55.2 61.5'}
          fill="none"
          stroke={FACE}
          strokeWidth="3"
          strokeLinecap="round"
        />
      )}

      <path d="M62 89 L79 72" fill="none" stroke={BRAND} strokeWidth="9" strokeLinecap="round" />

      {mood === 'thinking' && (
        <g fill={BRAND}>
          <circle className="quinn-dot quinn-dot-1" cx="83" cy="14" r="2.4" />
          <circle className="quinn-dot quinn-dot-2" cx="90.5" cy="9" r="3" />
          <circle className="quinn-dot quinn-dot-3" cx="97" cy="4.5" r="3.6" />
        </g>
      )}
      {mood === 'done' && (
        <path
          className="quinn-check"
          d="M79 12 L85 18 L96 5"
          fill="none"
          stroke={BRAND}
          strokeWidth="4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      {mood === 'attention' && (
        <>
          <circle className="quinn-ping" cx="85" cy="13" r="8" fill={BRAND} />
          <circle cx="85" cy="13" r="8" fill={BRAND} stroke="#fff" strokeWidth="3.5" />
        </>
      )}
    </svg>
  );
}
