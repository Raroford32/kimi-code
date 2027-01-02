import type OpenAI from 'openai';

import { headersToRecord, requestIdFromHeader } from '#/llm/protocol/kit/http';
import { withJsonBody } from '#/llm/protocol/kit/json-body';
import { defineProtocol, type ToolMessageConversion } from '#/llm/protocol/protocol';

import { createOpenAIClient } from '../openai/client';
import { decodeError } from '../openai/decode';
import { readOpenAIStream } from '../openai/stream';
import { getOpenAIResponsesModelCapability } from './capability';
import { createDecoder, replay, type RawChunk, type RawResponse } from './decode';
import type { OpenAIResponsesExtraParams } from './extra-params';
import {
  openAIResponsesPipeline,
  type NativeMessage,
  type NativeTool,
  type OpenAIResponsesParams,
  type Request,
} from './lower';

export type {
  RawChunk as OpenAIResponsesRawChunk,
  RawResponse as OpenAIResponsesRawResponse,
  RawUsage as OpenAIResponsesRawUsage,
} from './decode';
export { openAIResponsesModelLegality } from './legalize';
export {
  openAIResponsesPipeline,
  type Request as OpenAIResponsesRequest,
  type NativeMessage as OpenAIResponsesNativeMessage,
  type NativePart as OpenAIResponsesNativePart,
  type OpenAIResponsesParams,
} from './lower';

export interface OpenAIResponsesOptions {
  readonly extras?: OpenAIResponsesExtraParams;
  readonly toolMessageConversion?: ToolMessageConversion;
}

export const openAIResponsesProtocol = defineProtocol<
  OpenAIResponsesOptions,
  NativeMessage,
  NativeTool,
  OpenAIResponsesParams,
  Request,
  RawResponse,
  RawChunk,
  OpenAI
>({
  ...openAIResponsesPipeline,
  capability: getOpenAIResponsesModelCapability,
  client: createOpenAIClient,
  send: async (client: OpenAI, request, signal) => {
    const params = { ...request.params, stream: false as const };
    const { data, response } = await client.responses.create(params, withJsonBody(params, { signal })).withResponse();
    return {
      body: data as unknown as RawResponse,
      headers: headersToRecord(response.headers) ?? {},
    };
  },
  sendStream: async (client: OpenAI, request, signal) => {
    const params = { ...request.params, stream: true as const };
    const response = await client.responses.create(params, withJsonBody(params, { signal })).asResponse();
    return { body: readOpenAIStream<RawChunk>(response), headers: headersToRecord(response.headers) ?? {} };
  },
  decoder: (_module, sink) => createDecoder(sink),
  replay: (response: RawResponse) => replay(response),
  requestId: requestIdFromHeader('x-request-id'),
  decodeError,
});
