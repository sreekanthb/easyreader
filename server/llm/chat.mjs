// Chat Completions API, for local and third-party servers.
import { writeMessages } from './content.mjs';
import { INTERRUPTED, parseSSE } from './sse.mjs';

const writePart = part => (part.type === 'image'
  ? { type: 'image_url', image_url: { url: part.url, detail: 'high' } }
  : part);

export function buildBody(desc, request) {
  return {
    model: desc.model,
    messages: [
      { role: 'system', content: request.system }, ...writeMessages(request.messages, writePart),
    ],
    stream: true,
  };
}

export async function* parse(response) {
  let answered = false;
  for await (const { data } of parseSSE(response.body)) {
    if (data === '[DONE]') {
      yield { type: 'done' };
      return;
    }
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      continue;
    }
    if (chunk.error) {
      yield {
        type: 'error',
        code: chunk.error.code ?? chunk.error.type ?? 'failed',
        message: chunk.error.message ?? String(chunk.error),
      };
      return;
    }
    const text = chunk.choices?.[0]?.delta?.content;
    if (text) {
      answered = true;
      yield { type: 'delta', text };
    }
  }
  yield answered ? { type: 'done' } : INTERRUPTED;
}
