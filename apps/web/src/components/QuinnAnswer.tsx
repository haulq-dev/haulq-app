/**
 * Renders a Quinn answer's light markdown: paragraphs, **bold**, bullet and
 * numbered lists, headings and small tables. The system prompt asks for
 * exactly these shapes (short paragraphs, short lists, tables of at most four
 * columns).
 *
 * Built as React elements, never as HTML: the text comes from a model, so it
 * must not be able to inject markup. Anything this doesn't recognise shows as
 * the plain text it is. Half-streamed markup ("**Summ") shows as text until
 * its closing marker arrives.
 */

import { Fragment, type ReactNode } from 'react';

type Block =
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

export function parseBlocks(text: string): Block[] {
  const blocks: Block[] = [];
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

/** **bold** (or __bold__) inside one line. Everything else is text. */
export function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\*\*(.+?)\*\*|__(.+?)__/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(<strong key={m.index} className="font-semibold">{m[1] ?? m[2]}</strong>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function lines(text: string): ReactNode {
  return text.split('\n').map((l, i) => (
    <Fragment key={i}>
      {i > 0 && <br />}
      {inline(l)}
    </Fragment>
  ));
}

export function QuinnAnswer({ text }: { text: string }) {
  return (
    <div className="space-y-3">
      {parseBlocks(text).map((b, i) => {
        switch (b.kind) {
          case 'h':
            return <p key={i} className="font-semibold">{inline(b.text)}</p>;
          case 'p':
            return <p key={i}>{lines(b.lines.join('\n'))}</p>;
          case 'ul':
            return (
              <ul key={i} className="list-disc space-y-1 pl-6">
                {b.items.map((it, j) => <li key={j}>{lines(it)}</li>)}
              </ul>
            );
          case 'ol':
            return (
              <ol key={i} start={b.start} className="list-decimal space-y-1 pl-6">
                {b.items.map((it, j) => <li key={j}>{lines(it)}</li>)}
              </ol>
            );
          case 'table':
            return (
              <div key={i} className="overflow-x-auto">
                <table className="text-sm">
                  <thead>
                    <tr>{b.head.map((c, j) => <th key={j} className="border-b px-2 py-1 text-left font-semibold">{inline(c)}</th>)}</tr>
                  </thead>
                  <tbody>
                    {b.rows.map((r, j) => (
                      <tr key={j}>{r.map((c, k) => <td key={k} className="border-b px-2 py-1">{inline(c)}</td>)}</tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
        }
      })}
    </div>
  );
}
