// OpenAI Responses API, also spoken by OpenRouter.
import { writeMessages } from './content.mjs';
import { INTERRUPTED, parseJsonEvents } from './sse.mjs';

const writePart = part => (part.type === 'image'
  ? { type: 'input_image', image_url: part.url, detail: 'high' }
  : { type: 'input_text', text: part.text });

export function buildBody(desc, request, useSearch) {
  return {
    model: desc.model,
    instructions: request.system,
    input: writeMessages(request.messages, writePart),
    store: false,
    stream: true,
    ...(useSearch && { tools: [desc.searchTool] }),
  };
}

export async function* parse(response) {
  const sources = new Map();
  const searches = new Set();
  const cite = annotation => {
    if (annotation?.type !== 'url_citation' || !annotation.url) return;
    if (!sources.has(annotation.url)) {
      sources.set(annotation.url, { url: annotation.url, title: annotation.title || annotation.url });
    }
  };

  for await (const event of parseJsonEvents(response.body)) {
    switch (event.type) {
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        if (event.delta) yield { type: 'delta', text: event.delta };
        break;
      case 'response.web_search_call.in_progress':
      case 'response.web_search_call.searching':
        if (!searches.has(event.item_id)) {
          searches.add(event.item_id);
          yield { type: 'status', status: 'searching' };
        }
        break;
      case 'response.output_text.annotation.added':
        cite(event.annotation);
        break;
      case 'response.completed':
        for (const item of event.response?.output ?? []) {
          for (const part of item.content ?? []) part.annotations?.forEach(cite);
        }
        if (sources.size > 0) yield { type: 'sources', sources: [...sources.values()] };
        yield { type: 'done' };
        return;
      case 'response.failed': {
        const error = event.response?.error;
        yield {
          type: 'error',
          code: error?.code ?? 'failed',
          message: error?.message ?? 'The provider could not complete the response.',
        };
        return;
      }
      case 'response.incomplete':
        yield { type: 'error', code: 'incomplete', message: 'The response was cut off.' };
        return;
      case 'error': {
        const error = event.error ?? event;
        yield {
          type: 'error',
          code: error.code ?? 'failed',
          message: error.message ?? 'The provider reported an error.',
        };
        return;
      }
    }
  }
  yield INTERRUPTED;
}
