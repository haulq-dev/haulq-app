/**
 * Follow-up chips. QUINN_BUILD_PLAN.md, "Follow-up chips (1.7)".
 *
 * `suggest_followups` is a client tool offered on every route. It reads and
 * changes nothing: the loop turns its input into a `followups` SSE event and
 * answers it with a short `tool_result`.
 *
 * It lives beside the skill registry rather than in it. A skill is a data
 * lookup with a status line and a round against the 8-round cap; this is
 * neither. `tool_choice` is never forced (a 400 on Sonnet 5.5 and Opus 5.5):
 * the system prompt asks, and when the model doesn't call it, no chips show.
 */

import type Anthropic from '@anthropic-ai/sdk';

export const FOLLOWUPS_TOOL_NAME = 'suggest_followups';
export const MAX_FOLLOWUPS = 3;
export const FOLLOWUPS_RESULT = 'Shown to the user.';

export const FOLLOWUPS_TOOL: Anthropic.Beta.BetaTool = {
  name: FOLLOWUPS_TOOL_NAME,
  description:
    'Show the user up to three short follow-up questions as tappable buttons. ' +
    'Call it once, at the end of your answer, after the answer is written.',
  strict: true,
  // Strict schemas can't cap an array's length, so `followupsFrom` does.
  input_schema: {
    type: 'object',
    properties: {
      suggestions: {
        type: 'array',
        items: { type: 'string' },
        description: 'Up to three short questions, in the words the user would type.',
      },
    },
    required: ['suggestions'],
    additionalProperties: false,
  },
};

/** The usable questions in one tool call's input: trimmed, non-empty, unique, at most three. */
export function followupsFrom(input: unknown): string[] {
  const raw = (input as { suggestions?: unknown } | null)?.suggestions;
  if (!Array.isArray(raw)) return [];
  const clean = raw.filter((x): x is string => typeof x === 'string').map((x) => x.trim());
  return [...new Set(clean.filter(Boolean))].slice(0, MAX_FOLLOWUPS);
}
