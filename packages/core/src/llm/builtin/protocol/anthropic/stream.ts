import { AnthropicError, APIError } from '@anthropic-ai/sdk';

import { readEventStream } from '#/llm/protocol/kit/event-stream';

const CHUNK_EVENTS: ReadonlySet<string | undefined> = new Set([
  'message_start',
  'message_delta',
  'message_stop',
  'content_block_start',
  'content_block_delta',
  'content_block_stop',
]);

function parsedOrRaw(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return data;
  }
}

function streamError(data: string, headers: Headers): APIError {
  const body = parsedOrRaw(data);
  const type = (body as { readonly error?: { readonly type?: unknown } } | null)?.error?.type;
  return new APIError(
    undefined,
    body as object,
    undefined,
    headers,
    type as ConstructorParameters<typeof APIError>[4],
  );
}

export function readAnthropicStream<TChunk>(response: Response): AsyncIterable<TChunk> {
  if (response.body === null) throw new AnthropicError('The response to a streaming request has no body');
  return readEventStream(response.body, ({ event, data }) => {
    if (event === 'error') throw streamError(data, response.headers);
    return CHUNK_EVENTS.has(event) ? (JSON.parse(data) as TChunk) : undefined;
  });
}
