// Anthropic Messages API.
import { writeMessages } from './content.mjs';
import { INTERRUPTED, parseJsonEvents } from './sse.mjs';

function writePart(part) {
  if (part.type !== 'image') return part;
  const [, media_type, data] = /^data:(.+?);base64,(.+)$/.exec(part.url);
  return { type: 'image', source: { type: 'base64', media_type, data } };
}

export function buildBody(desc, request, useSearch) {
  return {
    model: desc.model,
    max_tokens: request.maxTokens,
    system: request.system,
    messages: writeMessages(request.messages, writePart),
    stream: true,
    ...(useSearch && { tools: [desc.searchTool] }),
  };
}

export async function* parse(response) {
  // Search results are only candidates; what the answer cites takes precedence.
  const found = new Map();
  const cited = new Map();
  const remember = (map, { url, title }) => {
    if (url && !map.has(url)) map.set(url, { url, title: title || url });
  };
  let stopReason = null;

  for await (const event of parseJsonEvents(response.body)) {
    switch (event.type) {
      case 'content_block_start': {
        const block = event.content_block;
        if (block?.type === 'server_tool_use') yield { type: 'status', status: 'searching' };
        else if (block?.type === 'web_search_tool_result' && Array.isArray(block.content)) {
          for (const result of block.content) remember(found, result);
        }
        break;
      }
      case 'content_block_delta':
        if (event.delta?.type === 'text_delta') yield { type: 'delta', text: event.delta.text };
        else if (event.delta?.type === 'citations_delta') remember(cited, event.delta.citation ?? {});
        break;
      case 'message_delta':
        stopReason = event.delta?.stop_reason ?? stopReason;
        break;
      case 'message_stop': {
        if (stopReason === 'pause_turn') {
          yield {
            type: 'delta',
            text: '\n\n_Search was paused by the provider. Use Regenerate to retry._',
          };
        }
        const sources = cited.size > 0 ? [...cited.values()] : [...found.values()].slice(0, 5);
        if (sources.length > 0) yield { type: 'sources', sources };
        yield { type: 'done' };
        return;
      }
      case 'error':
        yield {
          type: 'error',
          code: event.error?.type ?? 'failed',
          message: event.error?.message ?? 'The provider reported an error.',
        };
        return;
    }
  }
  yield INTERRUPTED;
}
