/**
 * A Quinn answer's light markdown, the same drawing as web's `QuinnAnswer.tsx`
 * (the parsing is shared). Built as React elements, never as HTML: the text
 * comes from a model, so it must not be able to inject markup, and a link in
 * it stays plain text.
 */

import { parseQuinnBlocks } from '@haulq/client';
import { Fragment, type ReactNode } from 'react';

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
      {parseQuinnBlocks(text).map((b, i) => {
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
