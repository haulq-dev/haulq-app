/**
 * Follow-up chips. QUINN_BUILD_PLAN.md, "Follow-up chips (1.7)".
 *
 * Quinn ends its answer with one line:
 *
 *   ⟦next⟧ Which invoices are past due? | How fast does Bluestem pay?
 *
 * The loop never streams that line to the user. `FollowupsFilter` holds back
 * just enough text to spot the marker, sends everything before it, and turns
 * what follows into the `followups` SSE event.
 *
 * Why not a tool call (the first version): on Claude Sonnet 5.5 and Opus 5.5,
 * text written before a tool call in the same response can come back as an
 * empty progress-update `thinking` block. An answer followed by `suggest_followups`
 * therefore reached the user as nothing at all. Found by the 1.8 cost test;
 * the stubbed tests could not see it. A marker line costs no extra call or
 * round, and works the same on every model.
 */

export const FOLLOWUPS_MARKER = '⟦next⟧';
export const MAX_FOLLOWUPS = 3;

/** The usable questions after the marker: trimmed, non-empty, unique, at most three. */
export function parseFollowups(tail: string): string[] {
  const clean = tail
    .split('|')
    .map((x) => x.replace(/\s+/g, ' ').trim())
    .filter((x) => x.length > 0 && x.length <= 120);
  return [...new Set(clean)].slice(0, MAX_FOLLOWUPS);
}

/** Answer text with the follow-ups line removed, for showing a stored answer again. */
export function stripFollowups(text: string): string {
  const i = text.indexOf(FOLLOWUPS_MARKER);
  return (i < 0 ? text : text.slice(0, i)).trimEnd();
}

/**
 * Passes streamed text through, minus the follow-ups line. `push` returns the
 * text that is safe to show now; `finish` returns whatever was held back and
 * the follow-ups found.
 */
export class FollowupsFilter {
  #held = '';
  #tail: string | null = null;

  push(delta: string): string {
    if (this.#tail !== null) {
      this.#tail += delta;
      return '';
    }
    const text = this.#held + delta;
    const at = text.indexOf(FOLLOWUPS_MARKER);
    if (at >= 0) {
      this.#tail = text.slice(at + FOLLOWUPS_MARKER.length);
      this.#held = '';
      return text.slice(0, at).trimEnd();
    }
    // Hold back a suffix that could be the start of the marker.
    let keep = 0;
    for (let n = Math.min(FOLLOWUPS_MARKER.length - 1, text.length); n > 0; n--) {
      if (FOLLOWUPS_MARKER.startsWith(text.slice(-n))) {
        keep = n;
        break;
      }
    }
    // Also hold the whitespace before it: a marker line is preceded by a
    // newline the user shouldn't see either.
    let cut = text.length - keep;
    while (cut > 0 && /\s/.test(text[cut - 1]!)) cut--;
    this.#held = text.slice(cut);
    return text.slice(0, cut);
  }

  finish(): { text: string; followups: string[] } {
    const text = this.#held;
    this.#held = '';
    return { text, followups: this.#tail === null ? [] : parseFollowups(this.#tail) };
  }
}
