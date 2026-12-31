import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSSE } from '../server/llm/sse.mjs';

async function parse(...chunks) {
  const encoder = new TextEncoder();
  async function* bytes() {
    for (const chunk of chunks) yield typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
  }
  return Array.fromAsync(parseSSE(bytes()));
}

test('events with either line ending, whatever the chunking', async () => {
  const expected = [{ event: 'a', data: '1' }, { event: 'message', data: '2' }];
  for (const text of ['event: a\ndata: 1\n\ndata: 2\n\n', 'event: a\r\ndata: 1\r\n\r\ndata:2\r\n\r\n']) {
    assert.deepEqual(await parse(text), expected);
    assert.deepEqual(await parse(...text), expected, 'one character per chunk');
  }
});

test('comments are skipped and data lines are joined', async () => {
  assert.deepEqual(
    await parse(': OPENROUTER PROCESSING\n\n: again\ndata: one\ndata:\ndata: two\n\n'),
    [{ event: 'message', data: 'one\n\ntwo' }]);
});

test('an unterminated last event is still delivered', async () => {
  assert.deepEqual(await parse('data: 1\n\nevent: b\ndata: last'),
    [{ event: 'message', data: '1' }, { event: 'b', data: 'last' }]);
});

test('characters split between chunks survive', async () => {
  const bytes = new TextEncoder().encode('data: naïve ∑\n\n');
  const cut = bytes.indexOf(0xc3) + 1;
  assert.deepEqual(await parse(bytes.slice(0, cut), bytes.slice(cut)),
    [{ event: 'message', data: 'naïve ∑' }]);
});
