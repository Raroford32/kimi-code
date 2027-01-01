import { finishWith, httpError, say, startFakeModel, withUsage, type FakeModel, type ModelRequest, type Step, type StepFactory } from '@moonshot-ai/testkit/model';
import { describe, expect, it, onTestFinished } from 'vitest';

import { createOutputLimitPolicy } from '#/llm/builtin/policy/output-limit';
import { anthropicProtocol } from '#/llm/builtin/protocol/anthropic/index';
import { googleGenAIProtocol } from '#/llm/builtin/protocol/google-genai/index';
import { openAIProtocol } from '#/llm/builtin/protocol/openai/index';
import { openAIResponsesProtocol } from '#/llm/builtin/protocol/openai-responses/index';
import { kimiAnthropicProtocol, kimiOpenAIProtocol, kimiResponsesProtocol } from '#/llm/builtin/provider/kimi/protocol';
import { createUserMessage } from '#/llm/message';
import type { LlmPolicy } from '#/llm/policy/policy';
import { createRequester } from '#/llm/requester';
import type { LlmRequest, LlmRequestModel } from '#/llm/request';
import type { LlmOutcome } from '#/llm/response';

const WINDOW = 262_144;
const PROMPT = 20_000;
const REST = WINDOW - PROMPT - 5243;

interface Asked {
  readonly protocol: LlmRequest['protocol']['base'];
  readonly name?: string;
  readonly limit?: LlmRequestModel['maxOutputTokens'];
  readonly estimate?: number;
  readonly thinking?: LlmRequestModel['thinking'];
  readonly adaptiveThinking?: boolean;
}

function ask(endpoint: FakeModel, policy: LlmPolicy, asked: Asked): Promise<LlmOutcome> {
  const { protocol, name = 'house-model', limit, estimate = PROMPT, thinking, adaptiveThinking } = asked;
  return createRequester().generate({
    protocol: { base: protocol },
    endpoint: { baseUrl: protocol === googleGenAIProtocol ? endpoint.origin : endpoint.baseUrl, credentials: { resolve: () => ({ apiKey: 'sk-own' }) } },
    model: { spec: { provider: 'own', name, maxContextSize: WINDOW, thinking: { adaptiveThinking } }, maxOutputTokens: limit, thinking },
    content: { messages: [createUserMessage('hi')], usedTokens: estimate },
    policy: { ...policy, retry: { maxAttemptsPerStep: 1 } },
  }, { signal: new AbortController().signal });
}

function limitIn({ body }: ModelRequest): number | undefined {
  const { max_tokens: messages, max_completion_tokens: chat, max_output_tokens: responses, generationConfig: google } = body as {
    max_tokens?: number;
    max_completion_tokens?: number;
    max_output_tokens?: number;
    generationConfig?: { maxOutputTokens?: number };
  };
  return messages ?? chat ?? responses ?? google?.maxOutputTokens;
}

async function startEndpoint(answer: Step): Promise<{ readonly endpoint: FakeModel; readonly limits: () => (number | undefined)[] }> {
  const endpoint = await startFakeModel({ checkRequests: false });
  onTestFinished(() => endpoint.close());
  endpoint.lane('side').unscripted({ reply: answer });
  return { endpoint, limits: () => endpoint.requests().map(limitIn) };
}

function refusing(reason: (limit: number) => string | undefined): StepFactory {
  return (request) => {
    const limit = limitIn(request);
    const message = limit === undefined ? undefined : reason(limit);
    return message === undefined ? say('ok') : httpError(400, { message });
  };
}

const countsThePrompt = (prompt = PROMPT, window = WINDOW): StepFactory =>
  refusing((limit) =>
    prompt + limit <= window
      ? undefined
      : `'max_tokens' or 'max_completion_tokens' is too large: ${limit}. This model's maximum context length is ${window} tokens and your request has ${prompt} input tokens (${limit} > ${window} - ${prompt}).`);

const writesAtMost = (most: number): StepFactory =>
  refusing((limit) => (limit <= most ? undefined : `max_tokens is too large: ${limit}. This model supports at most ${most} completion tokens, whereas you provided ${limit}.`));

describe('the output limit that a request asks for first', () => {
  it.each<Asked & { readonly title: string; readonly sent: number | undefined }>([
    { title: 'all that fits, for an unknown model that needs a limit', protocol: anthropicProtocol, sent: REST },
    { title: 'at least as much as before, when the window seems almost full', protocol: anthropicProtocol, estimate: WINDOW - 10_000, sent: 64_000 },
    { title: 'what a known Claude model can write', protocol: anthropicProtocol, name: 'claude-sonnet-4-6', sent: 128_000 },
    { title: 'what a known Claude model can write, also for a summary', protocol: anthropicProtocol, name: 'claude-opus-5-5', limit: 'rest-of-window', sent: 128_000 },
    { title: 'the limit of the user, also above what a known Claude model can write', protocol: anthropicProtocol, name: 'claude-sonnet-4-6', limit: 200_000, sent: 200_000 },
    { title: 'the limit of the user, however large', protocol: openAIProtocol, limit: 200_000, sent: 200_000 },
    { title: 'nothing, where the protocol allows it', protocol: openAIProtocol, sent: undefined },
    { title: 'nothing, where the protocol allows it', protocol: openAIResponsesProtocol, sent: undefined },
    { title: 'nothing, where the protocol allows it', protocol: googleGenAIProtocol, sent: undefined },
    { title: 'the rest of the window for a summary', protocol: openAIProtocol, limit: 'rest-of-window', sent: WINDOW - PROMPT },
    { title: 'the limit of the user when it fits', protocol: openAIProtocol, limit: 30_000, sent: 30_000 },
    { title: 'the rest of the window when the limit of the user does not fit', protocol: openAIProtocol, limit: 30_000, estimate: WINDOW - 20_000, sent: 20_000 },
    { title: 'enough for an answer when the window only seems to be full', protocol: openAIProtocol, limit: 30_000, estimate: WINDOW + 20_000, sent: 4000 },
  ])('is $title', async ({ sent, ...asked }) => {
    const { endpoint, limits } = await startEndpoint(say('ok'));

    expect((await ask(endpoint, createOutputLimitPolicy(), asked)).type).toBe('done');
    expect(limits()).toEqual([sent]);
  });
});

describe('an endpoint that counts the prompt and the output limit together', () => {
  it.each<Asked & { readonly title: string; readonly sent: readonly (number | undefined)[] }>([
    { title: 'Kimi, OpenAI chat', protocol: kimiOpenAIProtocol, sent: [WINDOW, undefined, undefined] },
    { title: 'Kimi, OpenAI responses', protocol: kimiResponsesProtocol, sent: [WINDOW, undefined, undefined] },
    { title: 'Kimi, Anthropic', protocol: kimiAnthropicProtocol, sent: [WINDOW, REST, REST] },
  ])('refuses a request once and gets all others as it wants them ($title)', async ({ sent, ...asked }) => {
    const { endpoint, limits } = await startEndpoint(countsThePrompt());
    const policy = createOutputLimitPolicy();

    expect((await ask(endpoint, policy, asked)).type).toBe('done');
    expect((await ask(endpoint, policy, asked)).type).toBe('done');
    expect(limits()).toEqual(sent);
  });

  it('gets a smaller limit when the prompt is longer than estimated, as often as needed', async () => {
    const { endpoint, limits } = await startEndpoint(countsThePrompt(180_000));
    const policy = createOutputLimitPolicy();

    expect((await ask(endpoint, policy, { protocol: anthropicProtocol, estimate: 120_000 })).type).toBe('done');
    expect(limits()).toEqual([136_901, 68_450]);
    expect((await ask(endpoint, policy, { protocol: anthropicProtocol, estimate: 180_000 })).type).toBe('done');
    expect(limits().slice(2)).toEqual([WINDOW - 180_000 - 5243]);
  });

  it('gets the limit of the user again as soon as it fits', async () => {
    const { endpoint, limits } = await startEndpoint(countsThePrompt(240_000));
    const policy = createOutputLimitPolicy();

    expect((await ask(endpoint, policy, { protocol: openAIProtocol, limit: 30_000, estimate: 230_000 })).type).toBe('done');
    expect((await ask(endpoint, policy, { protocol: openAIProtocol, limit: 20_000, estimate: 100_000 })).type).toBe('done');
    expect(limits()).toEqual([30_000, undefined, 20_000]);
  });

  it('gets a thinking budget below the limit', async () => {
    const { endpoint } = await startEndpoint(countsThePrompt(230_000));

    await ask(endpoint, createOutputLimitPolicy(), { protocol: anthropicProtocol, estimate: 230_000, thinking: { effort: 'high' }, adaptiveThinking: false });
    expect(endpoint.requests().map(({ body }) => (body as { thinking: { budget_tokens: number } }).thinking.budget_tokens)).toEqual([32_000, 13_450]);
  });

  it('reports a prompt that is too long as such, and later requests ask for as much as before', async () => {
    const { endpoint, limits } = await startEndpoint(countsThePrompt(WINDOW + 1));
    const policy = createOutputLimitPolicy();

    expect(await ask(endpoint, policy, { protocol: anthropicProtocol })).toMatchObject({ type: 'failed', error: { kind: 'context_overflow' } });
    const tries = limits().length;
    await ask(endpoint, policy, { protocol: anthropicProtocol });
    expect(limits()[tries]).toBe(REST);
  });
});

describe('an endpoint that refuses large output limits', () => {
  it.each<Asked & { readonly title: string; readonly most: number; readonly sent: readonly (number | undefined)[] }>([
    { title: 'an unknown model gets what it got before', protocol: anthropicProtocol, most: 64_000, sent: [REST, 64_000, 64_000] },
    { title: 'an unknown model gets less than before', protocol: anthropicProtocol, most: 8192, sent: [REST, 64_000, 32_000, 16_000, 8000, 8000] },
    { title: 'a known Claude model gets what it can write', protocol: anthropicProtocol, name: 'claude-sonnet-4-6', limit: 200_000, most: 128_000, sent: [200_000, 128_000, 128_000] },
    { title: 'a limit of the user falls back to what was sent before', protocol: openAIProtocol, limit: 200_000, most: 131_072, sent: [200_000, 131_072, 131_072] },
    { title: 'a limit of the user is left out', protocol: openAIProtocol, limit: 30_000, most: 16_384, sent: [30_000, undefined, undefined] },
    { title: 'a smaller window than configured', protocol: kimiOpenAIProtocol, most: 65_536, sent: [WINDOW, undefined, undefined] },
  ])('takes a smaller one or none, and later requests begin with it: $title', async ({ most, sent, ...asked }) => {
    const { endpoint, limits } = await startEndpoint(writesAtMost(most));
    const policy = createOutputLimitPolicy();

    expect((await ask(endpoint, policy, asked)).type).toBe('done');
    expect((await ask(endpoint, policy, asked)).type).toBe('done');
    expect(limits()).toEqual(sent);
  });

  it('gets what was sent before, even when it does not say why it refuses', async () => {
    const { endpoint, limits } = await startEndpoint(refusing((limit) => (limit <= 64_000 ? undefined : 'Invalid request')));

    expect((await ask(endpoint, createOutputLimitPolicy(), { protocol: anthropicProtocol })).type).toBe('done');
    expect(limits()).toEqual([REST, 64_000]);
  });

  it('is asked only once when it refuses something else', async () => {
    const { endpoint } = await startEndpoint(httpError(400, { message: 'Invalid tool schema' }));

    expect(await ask(endpoint, createOutputLimitPolicy(), { protocol: openAIProtocol, limit: 30_000 })).toMatchObject({ type: 'failed', error: { message: expect.stringContaining('Invalid tool schema') } });
    expect(endpoint.requests()).toHaveLength(1);
  });

  it('is asked only once when an answer filled the window', async () => {
    const { endpoint } = await startEndpoint(withUsage({ input: WINDOW - 500, output: 400 }, finishWith('truncated', say(''))));

    expect(await ask(endpoint, createOutputLimitPolicy(), { protocol: anthropicProtocol })).toMatchObject({ type: 'failed', error: { kind: 'context_overflow' } });
    expect(endpoint.requests()).toHaveLength(1);
  });
});
