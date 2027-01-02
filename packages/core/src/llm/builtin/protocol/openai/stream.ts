import { APIError, OpenAIError } from 'openai';

import { readEventStream } from '#/llm/protocol/kit/event-stream';

const LAST_EVENT = '[DONE]';

export function readOpenAIStream<TChunk>(response: Response): AsyncIterable<TChunk> {
  if (response.body === null) throw new OpenAIError('The response to a streaming request has no body');
  let ended = false;
  return readEventStream(response.body, ({ data }) => {
    ended ||= data.startsWith(LAST_EVENT);
    if (ended) return undefined;
    const chunk = JSON.parse(data) as { readonly error?: object } | null;
    if (chunk?.error) throw new APIError(undefined, chunk.error, undefined, response.headers);
    return (chunk ?? undefined) as TChunk | undefined;
  });
}
