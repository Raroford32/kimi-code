import type { LlmOutcome } from '@moonshot-ai/core/llm/response';
import { held, say, startFakeModel, type FakeModel } from '@moonshot-ai/testkit/model';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';

import type { ProviderConfig } from '#/features/providerCatalog/catalog/provider/provider';
import { ProviderCatalogService } from '#/features/providerCatalog/catalog/providerCatalogService';

const HOUR_MS = 60 * 60_000;

interface Provider {
  readonly name: string;
  readonly type: ProviderConfig['type'];
  readonly model?: string;
  readonly stream?: boolean;
}

const PROVIDERS: readonly Provider[] = [
  { name: 'openai', type: 'openai' },
  { name: 'openai_responses', type: 'openai_responses' },
  { name: 'anthropic', type: 'anthropic' },
  { name: 'anthropic without streaming', type: 'anthropic', stream: false },
  { name: 'bedrock', type: 'bedrock', model: 'anthropic.house-model' },
  { name: 'google-genai', type: 'google-genai' },
  { name: 'kimi', type: 'kimi' },
];

async function startEndpoint(): Promise<FakeModel> {
  const endpoint = await startFakeModel();
  onTestFinished(() => endpoint.close());
  return endpoint;
}

function ask(endpoint: FakeModel, { type, model = 'house-model', stream = true }: Provider): Promise<LlmOutcome> {
  const catalog = new ProviderCatalogService();
  onTestFinished(() => catalog.dispose());
  catalog.loadProviderConfigs({ own: { type, baseUrl: type === 'google-genai' ? endpoint.origin : endpoint.baseUrl, apiKey: 'sk-own' } }, 'own');
  catalog.loadModelRecords({ house: { provider: 'own', model, maxContextSize: 262_144 } }, 'house');
  return catalog.createRequester(catalog.get('house')).generate(
    { protocol: { stream }, content: { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } },
    { signal: new AbortController().signal },
  );
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterAll(() => {
  vi.useRealTimers();
});

describe('an endpoint that lets a request wait for hours', () => {
  it.each(PROVIDERS)('gets it once, and its answer counts ($name)', async (provider) => {
    const endpoint = await startEndpoint();
    endpoint.lane('side').script(held('queue', say('late but here')));
    const asking = ask(endpoint, provider);
    await endpoint.hold('queue').reached();
    await vi.advanceTimersByTimeAsync(2 * HOUR_MS);
    endpoint.hold('queue').release();

    expect(await asking).toMatchObject({ type: 'done', message: { content: [{ type: 'text', text: 'late but here' }] } });
    expect(endpoint.requests()).toHaveLength(1);
  });
});
