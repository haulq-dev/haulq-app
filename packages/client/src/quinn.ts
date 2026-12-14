/**
 * Quinn, the parts web and the iPhone app share: the API shapes, reading the
 * answer stream, the answer's light markdown and card figures, and the turns
 * of a conversation. The React hooks are in `quinn-react.ts`. No UI here.
 *
 * Nothing about buying credits belongs in this package. The iPhone app must
 * never show a price, a buy button or a purchase link (Apple 3.1.1), so
 * checkout stays in `apps/web`.
 *
 * The event format is `apps/api/src/quinn/README.md`.
 */

export interface QuinnBalance {
  available: number;
  /** The size of a month of plan credits, for the low warning. */
  planCredits: number;
  /** When plan credits next refresh, if known. */
  refreshesAt: string | null;
}

export type QuinnCardUnit = 'usd' | 'usd_per_mile' | 'count' | 'miles' | 'percent' | 'days';
export type QuinnCardTone = 'bad' | 'good';

export interface QuinnCardData {
  source: string;
  title: string;
  subtitle?: string;
  stats: Array<{ label: string; value: number | null; unit: QuinnCardUnit; note?: string; tone?: QuinnCardTone }>;
  bars?: {
    title: string;
    unit: QuinnCardUnit;
    rows: Array<{ label: string; value: number | null; note?: string; tone?: QuinnCardTone }>;
  };
}

export interface QuinnNudge {
  id: string;
  type: string;
  title: string;
  dollarsAtStake: number | null;
  action:
    | { kind: 'ask'; label: string; question: string }
    | { kind: 'link'; label: string; to: '/pay'; search: { newFor: string } }
    | { kind: 'link'; label: string; to: '/loads/$loadId'; params: { loadId: string } };
}

export type QuinnEvent =
  | { type: 'conversation'; conversationId: string }
  | { type: 'text'; delta: string }
  | { type: 'tool_status'; toolUseId: string; label: string; state: 'running' | 'done' | 'error' }
  | { type: 'done'; messageId: string; credits: number; creditsAvailable: number }
  | { type: 'card'; toolUseId: string; card: QuinnCardData }
  | { type: 'followups'; suggestions: string[] }
  | { type: 'error'; code: 'insufficient_credits' | 'daily_limit' | 'quinn_unavailable'; explanation: string };

/** Offered on an empty conversation. Each is answered by one reporting skill, so it shows a card. */
export const QUINN_STARTER_QUESTIONS = [
  'Who owes me money right now?',
  'Which brokers pay me the most per mile?',
  'How did last month go?',
] as const;

/** One SSE frame, or null for a comment or a frame this can't read. */
function parseFrame(frame: string): QuinnEvent | null {
  const type = /^event: ?(.+)$/m.exec(frame)?.[1]?.trim();
  const data = /^data: ?(.+)$/m.exec(frame)?.[1];
  if (!type || !data) return null;
  try {
    return { ...JSON.parse(data), type } as QuinnEvent;
  } catch {
    return null;
  }
}

/** Read an open event stream, handing each event to `onEvent`. Resolves when the stream ends. */
export async function readQuinnStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: QuinnEvent) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split('\n\n');
    buffer = frames.pop() ?? '';
    for (const frame of frames) {
      const event = parseFrame(frame);
      if (event) onEvent(event);
    }
  }
}

export interface QuinnTurn {
  key: number;
  question: string;
  answer: string;
  /** Skill calls still running, by tool use id. */
  tools: Record<string, string>;
  pending: boolean;
  messageId: string | null;
  credits: number;
  creditsLeft: number;
  feedback: 1 | -1 | null;
  error: string | null;
  /** The stream's error code, so a screen can word it its own way. */
  errorCode: string | null;
  followups: string[];
  /** Dashboard panels from reporting skills, one per skill, latest wins. */
  cards: QuinnCardData[];
}

export function newQuinnTurn(key: number, question: string): QuinnTurn {
  return {
    key,
    question,
    answer: '',
    tools: {},
    pending: true,
    messageId: null,
    credits: 0,
    creditsLeft: 0,
    feedback: null,
    error: null,
    errorCode: null,
    followups: [],
    cards: [],
  };
}

export function applyQuinnEvent(turn: QuinnTurn, event: QuinnEvent): QuinnTurn {
  switch (event.type) {
    case 'text':
      return { ...turn, answer: turn.answer + event.delta };
    case 'tool_status': {
      const tools = { ...turn.tools };
      if (event.state === 'running') tools[event.toolUseId] = event.label;
      else delete tools[event.toolUseId];
      return { ...turn, tools };
    }
    case 'done':
      return {
        ...turn,
        pending: false,
        tools: {},
        messageId: event.messageId,
        credits: event.credits,
        creditsLeft: event.creditsAvailable,
      };
    case 'card':
      return event.card && typeof event.card === 'object'
        ? { ...turn, cards: [...turn.cards.filter((c) => c.source !== event.card.source), event.card] }
        : turn;
    case 'followups':
      return { ...turn, followups: Array.isArray(event.suggestions) ? event.suggestions.slice(0, 3) : [] };
    case 'error':
      return { ...turn, pending: false, tools: {}, error: event.explanation, errorCode: event.code };
    default:
      return turn;
  }
}

export function formatQuinnValue(value: number | null, unit: QuinnCardUnit): string {
  if (value === null) return '—';
  switch (unit) {
    case 'usd':
      return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    case 'usd_per_mile':
      return `$${value.toFixed(2)}/mi`;
    case 'percent':
      return `${value}%`;
    case 'days':
      return `${value} ${value === 1 ? 'day' : 'days'}`;
    case 'miles':
      return `${value.toLocaleString('en-US')} mi`;
    default:
      return value.toLocaleString('en-US');
  }
}

/** A piece of an answer's markdown. The text comes from a model, so screens draw it as text, never as HTML. */
export type QuinnBlock =
  | { kind: 'p'; lines: string[] }
  | { kind: 'ul' | 'ol'; items: string[]; start: number }
  | { kind: 'h'; text: string }
  | { kind: 'table'; head: string[]; rows: string[][] };

const BULLET = /^\s*[-*•]\s+(.*)$/;
const NUMBERED = /^\s*(\d+)[.)]\s+(.*)$/;
const HEADING = /^\s*#{1,6}\s+(.*)$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function cells(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

export function parseQuinnBlocks(text: string): QuinnBlock[] {
  const blocks: QuinnBlock[] = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === '') {
      i++;
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      blocks.push({ kind: 'h', text: h[1]! });
      i++;
      continue;
    }
    if (TABLE_ROW.test(line) && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]!)) {
      const head = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && TABLE_ROW.test(lines[i]!)) rows.push(cells(lines[i++]!));
      blocks.push({ kind: 'table', head, rows });
      continue;
    }
    const b = BULLET.exec(line);
    const n = NUMBERED.exec(line);
    if (b || n) {
      const kind = b ? 'ul' : 'ol';
      const re = b ? BULLET : NUMBERED;
      const items: string[] = [];
      const start = n ? Number(n[1]) : 1;
      while (i < lines.length) {
        const m = re.exec(lines[i]!);
        if (m) {
          items.push((b ? m[1] : m[2])!);
          i++;
        } else if (lines[i]!.trim() !== '' && /^\s{2,}/.test(lines[i]!) && items.length) {
          // An indented continuation or sub-item: keep it with the item above.
          items[items.length - 1] += `\n${lines[i]!.trim()}`;
          i++;
        } else break;
      }
      blocks.push({ kind, items, start });
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !BULLET.test(lines[i]!) &&
      !NUMBERED.test(lines[i]!) &&
      !HEADING.test(lines[i]!) &&
      !TABLE_ROW.test(lines[i]!)
    ) {
      para.push(lines[i++]!);
    }
    if (para.length === 0) para.push(lines[i++]!); // a lone table-looking row: plain text
    blocks.push({ kind: 'p', lines: para });
  }
  return blocks;
}
