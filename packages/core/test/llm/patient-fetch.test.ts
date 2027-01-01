import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Socket, type AddressInfo } from 'node:net';

import { deferred } from '@moonshot-ai/testkit/fixtures';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';

import { createPatientFetch, LLM_HEADERS_TIMEOUT_ENV, resolveLlmHeadersTimeoutMs } from '#/llm/transport/patient-fetch';

const HOUR_MS = 60 * 60_000;

async function listen(answer: (request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
  const server = createServer(answer);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

function held(): { readonly url: Promise<string>; readonly response: Promise<ServerResponse> } {
  const { promise, resolve } = deferred<ServerResponse>();
  return { url: listen((_request, response) => resolve(response)), response: promise };
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterAll(() => {
  vi.useRealTimers();
});

describe('the fetch for model requests', () => {
  it('waits for the beginning and for the rest of an answer as long as the connection lives', async () => {
    const { url, response } = held();
    const fetching = createPatientFetch({})(await url, { method: 'POST', body: '{}' });
    const answer = await response;

    await vi.advanceTimersByTimeAsync(HOUR_MS);
    answer.write('first ');
    const reading = (await fetching).text();
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    answer.end('last');

    await expect(reading).resolves.toBe('first last');
  });

  it('gives up after the time that the user sets for the beginning of an answer, but not in the middle of one', async () => {
    const env = { [LLM_HEADERS_TIMEOUT_ENV]: '45000' };
    const late = held();
    const failing = expect(createPatientFetch(env)(await late.url)).rejects.toMatchObject({ cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } });
    await late.response;
    await vi.advanceTimersByTimeAsync(50_000);
    await failing;

    const slow = held();
    const fetching = createPatientFetch(env)(await slow.url);
    const answer = await slow.response;
    answer.write('first ');
    const reading = (await fetching).text();
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    answer.end('last');
    await expect(reading).resolves.toBe('first last');
  });

  it('asks the system to probe an idle connection, so that a dead one is noticed', async () => {
    const setKeepAlive = vi.spyOn(Socket.prototype, 'setKeepAlive');
    const url = await listen((_request, response) => response.end('ok'));

    await (await createPatientFetch({})(url)).text();

    const port = Number(new URL(url).port);
    const probed = setKeepAlive.mock.calls.filter((_call, index) => (setKeepAlive.mock.contexts[index] as Socket).remotePort === port);
    expect(probed).toEqual([[true, 60_000]]);
  });

  it('accepts a positive number of milliseconds as the limit of the user and rejects anything else', () => {
    expect(resolveLlmHeadersTimeoutMs({})).toBeUndefined();
    expect(resolveLlmHeadersTimeoutMs({ [LLM_HEADERS_TIMEOUT_ENV]: '' })).toBeUndefined();
    expect(resolveLlmHeadersTimeoutMs({ [LLM_HEADERS_TIMEOUT_ENV]: '45000' })).toBe(45_000);
    expect(resolveLlmHeadersTimeoutMs({ [LLM_HEADERS_TIMEOUT_ENV]: ' 1 ' })).toBe(1);
    for (const value of ['abc', '0', '-1', '1.5', '3000000000']) {
      expect(() => resolveLlmHeadersTimeoutMs({ [LLM_HEADERS_TIMEOUT_ENV]: value })).toThrow(LLM_HEADERS_TIMEOUT_ENV);
    }
  });
});
