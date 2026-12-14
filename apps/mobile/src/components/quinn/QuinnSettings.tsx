/** Quinn's card on the More screen: the AI data choice, to read again or change. */

import { useState } from 'react';
import { useAiConsent, writeAiConsent } from '../../lib/quinn.ts';
import { Card } from '../ui.tsx';
import { useQuinn } from './Quinn.tsx';
import { QuinnConsent } from './QuinnConsent.tsx';

export function QuinnSettings() {
  const quinn = useQuinn();
  const consent = useAiConsent();
  const [reviewing, setReviewing] = useState(false);
  if (!quinn) return null;

  return (
    <Card title="Quinn, the AI assistant">
      <p className="text-sm text-slate">
        {consent === 'allowed'
          ? 'Allowed to send your questions and the records it needs to Anthropic, its AI provider.'
          : "Not allowed to send anything to Anthropic, its AI provider, so it can't answer."}
      </p>
      {reviewing ? (
        <div className="-mx-4 mt-3 flex flex-col border-t border-line">
          <QuinnConsent onChosen={() => setReviewing(false)} />
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap gap-4">
          <button type="button" className="text-sm text-brand underline" onClick={() => setReviewing(true)}>
            Review AI data sharing
          </button>
          {consent === 'allowed' && (
            <button type="button" className="text-sm text-brand underline" onClick={() => writeAiConsent('declined')}>
              Turn off
            </button>
          )}
        </div>
      )}
    </Card>
  );
}
