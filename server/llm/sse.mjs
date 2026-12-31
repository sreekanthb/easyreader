/** Far more than any answer; an endless one counts as cut off. */
const MAX_BYTES = 20_000_000;

/** Splits a byte stream of server-sent events into `{event, data}` messages. */
export async function* parseSSE(byteStream) {
  const decoder = new TextDecoder();
  let buffer = '';
  let event = '';
  let data = [];

  // Consumes one line; returns a message when the line completes one.
  const feed = line => {
    if (line === '') {
      const message = data.length > 0 ? { event: event || 'message', data: data.join('\n') } : null;
      event = '';
      data = [];
      return message;
    }
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data.push(value);
    else if (field === 'event') event = value;
    return null;
  };

  const withoutCR = line => (line.endsWith('\r') ? line.slice(0, -1) : line);

  let size = 0;
  for await (const chunk of byteStream) {
    size += chunk.length;
    if (size > MAX_BYTES) return;
    // What is left in the buffer is known to hold no line end.
    let end = buffer.length;
    buffer += decoder.decode(chunk, { stream: true });
    let start = 0;
    while ((end = buffer.indexOf('\n', end)) >= 0) {
      const message = feed(withoutCR(buffer.slice(start, end)));
      end++;
      start = end;
      if (message) yield message;
    }
    buffer = buffer.slice(start);
  }
  buffer += decoder.decode();
  if (buffer) feed(withoutCR(buffer));
  const last = feed('');
  if (last) yield last;
}

/** Yields the JSON payload of each message; `[DONE]` markers and other non-JSON are skipped. */
export async function* parseJsonEvents(byteStream) {
  for await (const { data } of parseSSE(byteStream)) {
    let payload;
    try {
      payload = JSON.parse(data);
    } catch {
      continue;
    }
    if (payload !== null && typeof payload === 'object') yield payload;
  }
}

export const INTERRUPTED = {
  type: 'error',
  code: 'interrupted',
  message: 'The connection ended before the response completed.',
};
