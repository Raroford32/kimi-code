import OpenAI from 'openai';

import type { ResolvedEndpoint } from '#/llm/endpoint';
import { LONGEST_SDK_TIMEOUT_MS } from '#/llm/transport/patient-fetch';

export function createOpenAIClient(endpoint: ResolvedEndpoint): OpenAI {
  return new OpenAI({
    apiKey: endpoint.apiKey ?? 'unused',
    baseURL: endpoint.baseUrl,
    defaultHeaders: endpoint.headers,
    maxRetries: 0,
    timeout: LONGEST_SDK_TIMEOUT_MS,
    fetch: endpoint.fetch,
  });
}
