/**
 * The one-time question before anything goes to the AI provider (Apple
 * Guideline 5.1.2(i)). What it says is sent matches the privacy policy at
 * haulq.ai/privacy, "Quinn, the AI assistant". If either changes, change
 * both, and bump `AI_CONSENT_KEY` so people are asked again.
 *
 * No link to haulq.ai here: its pages carry pricing (Guideline 3.1.1).
 */

import { tapFeedback } from '../../lib/haptics.ts';
import { writeAiConsent } from '../../lib/quinn.ts';
import { QuinnMascot } from './QuinnMascot.tsx';

export function QuinnConsent({ onChosen }: { onChosen?: () => void }) {
  const choose = (choice: 'allowed' | 'declined') => {
    tapFeedback();
    writeAiConsent(choice);
    onChosen?.();
  };
  return (
    <section aria-label="Before you ask Quinn" className="quinn-rise flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-5 py-4 text-[15px] leading-relaxed text-slate">
        <div className="flex flex-col items-center gap-3 pb-1 text-center">
          <QuinnMascot size="xl" />
          <h2 className="text-xl text-quinn">Before you ask Quinn</h2>
        </div>
        <p>
          Quinn is an AI assistant. To answer you, it sends your question and the HaulQ records it needs, such as loads,
          invoices, payments, brokers, documents and drivers' credential dates, to <strong>Anthropic</strong>, an AI
          provider.
        </p>
        <p>Anthropic writes the answer for us, under terms that don't allow it to use that content to train its models.</p>
        <p>
          HaulQ keeps your conversations with your carrier's records. Quinn only reads: it can't change a record or send a
          message.
        </p>
        <p className="text-sm text-mute">Quinn can make mistakes. Check rates, dates and compliance details before you act on them.</p>
      </div>
      <div className="space-y-2 px-5 pt-2 pb-[max(env(safe-area-inset-bottom),1rem)]">
        <button type="button" className="hq-btn hq-btn-brand w-full !rounded-full" onClick={() => choose('allowed')}>
          Allow
        </button>
        <button type="button" className="hq-btn hq-btn-ghost w-full !rounded-full" onClick={() => choose('declined')}>
          Not now
        </button>
      </div>
    </section>
  );
}
