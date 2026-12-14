import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyQuinnEvent, newQuinnTurn, parseQuinnBlocks, readQuinnStream, type QuinnEvent } from './quinn.ts';

const bytes = (chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk));
      c.close();
    },
  });

describe('readQuinnStream', () => {
  it('reads frames split across chunks, and skips what it cannot read', async () => {
    const events: QuinnEvent[] = [];
    await readQuinnStream(
      bytes([': ping\n\n', 'event: text\nda', 'ta: {"delta":"Hi"}\n\nevent: text\ndata: nope\n\n']),
      (e) => events.push(e),
    );
    assert.deepEqual(events, [{ type: 'text', delta: 'Hi' }]);
  });
});

describe('applyQuinnEvent', () => {
  it('builds up an answer and keeps the error code', () => {
    let turn = newQuinnTurn(0, 'q');
    turn = applyQuinnEvent(turn, { type: 'tool_status', toolUseId: 't', label: 'Checking…', state: 'running' });
    assert.deepEqual(Object.values(turn.tools), ['Checking…']);
    turn = applyQuinnEvent(turn, { type: 'text', delta: 'a' });
    turn = applyQuinnEvent(turn, { type: 'error', code: 'insufficient_credits', explanation: 'no' });
    assert.equal(turn.answer, 'a');
    assert.equal(turn.pending, false);
    assert.equal(turn.errorCode, 'insufficient_credits');
  });
});

describe('parseQuinnBlocks', () => {
  it('reads paragraphs, lists and tables', () => {
    const kinds = parseQuinnBlocks('Hi\n\n- a\n- b\n\n| x |\n|---|\n| 1 |').map((b) => b.kind);
    assert.deepEqual(kinds, ['p', 'ul', 'table']);
  });
});
