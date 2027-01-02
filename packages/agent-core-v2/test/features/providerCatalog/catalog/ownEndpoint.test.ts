import type { LlmOutcome } from '@moonshot-ai/core/llm/response';
import { held, httpError, say, startFakeModel, type FakeModel, type StepFactory } from '@moonshot-ai/testkit/model';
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

function startAgents(baseUrl: string, { type, model = 'house-model', stream = true }: Omit<Provider, 'name'>): () => Promise<LlmOutcome> {
  const catalog = new ProviderCatalogService();
  onTestFinished(() => catalog.dispose());
  catalog.loadProviderConfigs({ own: { type, baseUrl, apiKey: 'sk-own' } }, 'own');
  catalog.loadModelRecords({ house: { provider: 'own', model, maxContextSize: 262_144 } }, 'house');
  return () => catalog.createRequester(catalog.get('house')).generate(
    { protocol: { stream }, content: { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } },
    { signal: new AbortController().signal },
  );
}

// For the whole file, because undici keeps one timer for all its time limits. It would stand still in all tests but the first.
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterAll(() => {
  vi.useRealTimers();
});

describe('an endpoint that lets a request wait for hours', () => {
  it.each(PROVIDERS)('gets it once, and its answer counts ($name)', async ({ type, ...provider }) => {
    const endpoint = await startEndpoint();
    endpoint.lane('side').script(held('queue', say('late but here')));
    const asking = startAgents(type === 'google-genai' ? endpoint.origin : endpoint.baseUrl, { type, ...provider })();
    await endpoint.hold('queue').reached();
    await vi.advanceTimersByTimeAsync(2 * HOUR_MS);
    endpoint.hold('queue').release();

    expect(await asking).toMatchObject({ type: 'done', message: { content: [{ type: 'text', text: 'late but here' }] } });
    expect(endpoint.requests()).toHaveLength(1);
  });
});

const strict: StepFactory = ({ body }) => {
  const { max_completion_tokens: limit } = body as { max_completion_tokens?: number };
  return limit === undefined ? say('ok') : httpError(400, { message: `'max_tokens' or 'max_completion_tokens' is too large: ${String(limit)}. This model's maximum context length is 262144 tokens.` });
};

describe('an endpoint that refuses the output limit of a request', () => {
  it('refuses it for one agent only, as the others know it then', async () => {
    const endpoint = await startEndpoint();
    endpoint.lane('side').script(strict, strict, strict);
    const agent = startAgents(endpoint.baseUrl, { type: 'kimi' });

    expect((await agent()).type).toBe('done');
    expect((await agent()).type).toBe('done');
    expect(endpoint.requests().map(({ body }) => (body as { max_completion_tokens?: number }).max_completion_tokens)).toEqual([262_144, undefined, undefined]);
  });

  it('is asked only once when it is the API of Kimi, which never does so because of the limit', async () => {
    const endpoint = await startEndpoint();
    endpoint.lane('side').script(strict);
    vi.stubGlobal('fetch', endpoint.fetch);
    onTestFinished(() => { vi.unstubAllGlobals(); });

    expect(await startAgents('https://api.moonshot.ai/v1', { type: 'kimi' })()).toMatchObject({ type: 'failed', error: { kind: 'context_overflow' } });
    expect(endpoint.requests()).toHaveLength(1);
  });
});

describe('an endpoint that cannot be reached', () => {
  function unreachable(endpoint: FakeModel): { away: boolean; asked: number } {
    const connection = { away: false, asked: 0 };
    vi.stubGlobal('fetch', (...request: Parameters<typeof fetch>) => {
      connection.asked += 1;
      if (!connection.away) return endpoint.fetch(...request);
      return Promise.reject(new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8000'), { code: 'ECONNREFUSED' }) }));
    });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    return connection;
  }

  it.each(PROVIDERS)('gets the request again when it has answered before, as it may only restart ($name)', async ({ type, ...provider }) => {
    const endpoint = await startEndpoint();
    const connection = unreachable(endpoint);
    const agent = startAgents('http://127.0.0.1:8000/v1', { type, ...provider });
    endpoint.lane('side').script(say('first'), say('second'));
    expect((await agent()).type).toBe('done');

    connection.away = true;
    const asking = agent();
    await vi.advanceTimersByTimeAsync(20_000);
    connection.away = false;
    await vi.advanceTimersByTimeAsync(20_000);

    expect(await asking).toMatchObject({ type: 'done', message: { content: [{ type: 'text', text: 'second' }] } });
  });

  it('is asked only once when it has never answered, as its URL may be wrong', async () => {
    const connection = unreachable(await startEndpoint());
    connection.away = true;

    expect(await startAgents('http://127.0.0.1:8000/v1', { type: 'openai' })()).toMatchObject({ type: 'failed', error: { kind: 'connection' } });
    expect(connection.asked).toBe(1);
  });
});
