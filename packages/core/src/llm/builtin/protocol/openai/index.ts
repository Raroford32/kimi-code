import type OpenAI from 'openai';

import { headersToRecord, requestIdFromHeader } from '#/llm/protocol/kit/http';
import { withJsonBody } from '#/llm/protocol/kit/json-body';
import { defineProtocol, type ToolMessageConversion } from '#/llm/protocol/protocol';

import { getOpenAILegacyModelCapability } from './capability';
import { createOpenAIClient } from './client';
import { createDecoder, decodeError, replay, type RawChunk, type RawResponse } from './decode';
import type { OpenAIExtraParams } from './extra-params';
import {
  openAIPipeline,
  type NativeMessage,
  type NativeTool,
  type OpenAIParams,
  type Request,
} from './lower';
import { readOpenAIStream } from './stream';

export { KNOWN_REASONING_KEYS as OPENAI_REASONING_KEYS } from './decode';
export type {
  RawChunk as OpenAIRawChunk,
  RawResponse as OpenAIRawResponse,
  RawStreamToolCallDelta as OpenAIRawStreamToolCallDelta,
  RawUsage as OpenAIRawUsage,
} from './decode';
export {
  lowerMessage,
  openAIPipeline,
  type NativeMessage as OpenAINativeMessage,
  type OpenAILowerContext,
  type Request as OpenAIRequest,
  type NativePart as OpenAINativePart,
  type NativeToolCall as OpenAINativeToolCall,
  type OpenAIParams,
} from './lower';
export { openAIModelLegality, resolveOpenAIReasoningKey } from './legalize';

export interface OpenAIOptions {
  readonly extras?: OpenAIExtraParams;
  readonly reasoningKey?: string;
  readonly detectedReasoningKey?: string | (() => string | undefined);
  readonly onReasoningKey?: (reasoningKey: string) => void;
  readonly toolMessageConversion?: ToolMessageConversion;
}

export const openAIProtocol = defineProtocol<
  OpenAIOptions,
  NativeMessage,
  NativeTool,
  OpenAIParams,
  Request,
  RawResponse,
  RawChunk,
  OpenAI
>({
  ...openAIPipeline,
  capability: getOpenAILegacyModelCapability,
  client: createOpenAIClient,
  send: async (client: OpenAI, request, signal) => {
    const params = { ...request.params, stream: false as const };
    const { data, response } = await client.chat.completions
      .create(params, withJsonBody(params, { signal }))
      .withResponse();
    return { body: data as unknown as RawResponse, headers: headersToRecord(response.headers) ?? {} };
  },
  sendStream: async (client: OpenAI, request, signal) => {
    const params = { ...request.params, stream: true as const, stream_options: { include_usage: true } };
    const response = await client.chat.completions.create(params, withJsonBody(params, { signal })).asResponse();
    return { body: readOpenAIStream<RawChunk>(response), headers: headersToRecord(response.headers) ?? {} };
  },
  decoder: (module, sink) =>
    createDecoder(sink, module.passthroughKey, module.options?.reasoningKey, module.options?.onReasoningKey),
  replay: (response: RawResponse) => replay(response),
  requestId: requestIdFromHeader('x-request-id'),
  decodeError,
});
