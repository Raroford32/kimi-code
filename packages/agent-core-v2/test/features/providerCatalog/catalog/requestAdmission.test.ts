import type { LlmAdmission } from '@moonshot-ai/core/llm/policy/admission';
import type { LlmRequest } from '@moonshot-ai/core/llm/request';
import type { LlmErrorMessage } from '@moonshot-ai/core/llm/response';
import { deferred } from '@moonshot-ai/testkit/fixtures';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RequestAdmission, type RequestLine } from '#/features/providerCatalog/catalog/requestAdmission';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** How long it takes until a refusal is back, at most. They do not come back in the order in which the requests were sent. */
const ROUND_TRIP_MS = 300;
const NO_DETAILS = { requestId: null, retryAfterMs: null, headers: null, retryable: true };
const RATE_LIMIT: LlmErrorMessage = { kind: 'rate_limit', message: 'Too many requests.', ...NO_DETAILS };
const UNREACHABLE: LlmErrorMessage = { kind: 'connection', message: 'connect ECONNREFUSED 127.0.0.1:8000', retryable: false };
const OVERLOADED: LlmErrorMessage = { kind: 'overloaded', message: 'The engine is currently overloaded.', ...NO_DETAILS };

/** In the simulated time of the fake timers. */
function sleep(ms: number): Promise<void> {
  const over = deferred();
  setTimeout(over.resolve, ms);
  return over.promise;
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** The same numbers in every run. */
function numbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 16_807) % 2_147_483_647;
    return state / 2_147_483_647;
  };
}

interface Ask {
  readonly background?: boolean;
  readonly continues?: boolean;
  readonly signal?: AbortSignal;
  /** Until the first token, and for the rest of the answer. */
  readonly ms?: readonly [number, number];
  /** The request fails after the first part of the time, for another reason than too many requests. */
  readonly fails?: LlmErrorMessage;
}

type Ending = 'answered' | 'failed' | 'given up' | 'stopped';

/** A provider that takes a request or refuses it, and agents that ask again by themselves after a growing pause. */
class Provider {
  open = 0;
  sent = 0;
  refused = 0;
  /** What it has worked so far, for all requests together. */
  busyMs = 0;
  private busySince = 0;

  constructor(
    private readonly takes: (open: number) => boolean,
    private readonly admission: LlmAdmission | null = new RequestAdmission(),
    private readonly refusal = RATE_LIMIT,
    private readonly delays = numbers(5),
  ) {}

  async ask({ background = true, continues = false, signal = new AbortController().signal, ms = [SECOND, 9 * SECOND], fails }: Ask = {}): Promise<Ending> {
    const messages = [{ role: 'user', content: [] }, ...(continues ? [{ role: 'assistant', content: [], toolCalls: [] }] : [])];
    const ticket = this.admission?.admit({ attributes: { background }, content: { messages } } as unknown as LlmRequest);
    try {
      for (let pause = 500; ; pause = Math.min(pause * 2, 32 * SECOND)) {
        const wait = await ticket?.enter(signal);
        if (signal.aborted) return 'stopped';
        if (wait?.type === 'pointless') return 'given up';
        this.sent += 1;
        if (this.takes(this.open)) break;
        this.refused += 1;
        await sleep(ROUND_TRIP_MS * this.delays());
        if (ticket?.left(this.refusal) !== 'line_up_again') await sleep(pause);
      }
      this.count(1);
      await sleep(ms[0]);
      if (fails === undefined) {
        ticket?.answered();
        await sleep(ms[1]);
      }
      this.count(-1);
      ticket?.left(fails);
      return fails === undefined ? 'answered' : 'failed';
    } finally {
      ticket?.left();
    }
  }

  /** Average number of open requests while the given time passes. */
  async averageOpen(ms: number): Promise<number> {
    this.count(0);
    const before = this.busyMs;
    await pass(ms);
    this.count(0);
    return (this.busyMs - before) / ms;
  }

  private count(change: number): void {
    const now = performance.now();
    this.busyMs += this.open * (now - this.busySince);
    this.busySince = now;
    this.open += change;
  }
}

/** Agents that send one request after the other, with a short pause between them. Resolves with the time that took. */
async function work(provider: Provider, { agents = 127, requests = 5, seed = 1, firstToken = SECOND, onEnd = (_ms: number) => {} } = {}): Promise<number> {
  const started = performance.now();
  await Promise.all(Array.from({ length: agents }, async (_, agent) => {
    const random = numbers(seed * 1000 + agent + 1);
    await sleep(agent * 20);
    for (let request = 0; request < requests; request += 1) {
      await provider.ask({ continues: request > 0, ms: [firstToken, (4 + 6 * random()) * SECOND] });
      await sleep(random() * SECOND);
    }
    onEnd(performance.now() - started);
  }));
  return performance.now() - started;
}

async function timeOf(run: Promise<number>): Promise<number> {
  let ms: number | undefined;
  void run.then((result) => { ms = result; });
  while (ms === undefined) await pass(SECOND);
  return ms;
}

const atMost = (limit: number) => (open: number) => open < limit;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
});

it('sends every request at once as long as the provider takes them', async () => {
  const provider = new Provider(() => true);
  for (let request = 0; request < 1000; request += 1) void provider.ask();
  await pass(0);
  expect(provider.open).toBe(1000);
});

it('does not hold the others back because of a single refusal', async () => {
  let asked = 0;
  const provider = new Provider(() => (asked += 1) !== 2);
  for (let request = 0; request < 8; request += 1) {
    void provider.ask();
    await pass(ROUND_TRIP_MS);
  }
  expect(provider.refused).toBe(1);
  expect(provider.open).toBe(8);
});

it.each<LlmErrorMessage>([
  RATE_LIMIT,
  OVERLOADED,
  { kind: 'status', message: 'Bad Gateway', statusCode: 502, ...NO_DETAILS },
  UNREACHABLE,
])('notices that the provider takes no more when it says "$message", also when the last refusal comes back first', async (refusal) => {
  let delay = 1;
  const provider = new Provider(atMost(3), new RequestAdmission(), refusal, () => (delay -= 0.2));
  void provider.ask();
  await pass(10 * SECOND);
  for (let request = 0; request < 6; request += 1) void provider.ask();
  await pass(ROUND_TRIP_MS);
  void provider.ask();
  await pass(0);
  expect(provider.sent).toBe(7);
});

it('holds no request back for an address that cannot be reached and has never answered', async () => {
  const admission = new RequestAdmission();
  const signal = new AbortController().signal;
  const request = { attributes: { background: true }, content: { messages: [] } } as unknown as LlmRequest;
  for (let subagents = 0; subagents < 20; subagents += 1) {
    const tickets = [admission.admit(request), admission.admit(request)];
    expect(tickets.map((ticket) => ticket.enter(signal))).toEqual([undefined, undefined]);
    expect(tickets.map((ticket) => ticket.left(UNREACHABLE))).toEqual(['attempt_counts', 'attempt_counts']);
  }
});

describe('a provider that takes 30 requests at once', () => {
  it.each([
    { first: 'at once', firstToken: 100, refusal: RATE_LIMIT },
    { first: 'after 8 s', firstToken: 8 * SECOND, refusal: OVERLOADED },
  ])('has 30 to work on all the time and refuses few when it begins to answer $first and says "$refusal.message"', async ({ firstToken, refusal }) => {
    const provider = new Provider(atMost(30), new RequestAdmission(), refusal);
    const working = work(provider, { firstToken });
    await pass(10 * SECOND);
    expect(await provider.averageOpen(2 * MINUTE)).toBeGreaterThan(29.5);
    await timeOf(working);
    expect(provider.sent - provider.refused).toBe(127 * 5);
    expect(provider.refused).toBeLessThan(130);
  });

  it.each([
    { first: 'at once', firstToken: 100 },
    { first: 'after 8 s', firstToken: 8 * SECOND },
  ])('gets more soon after it takes more, and fewer when it takes fewer, when it begins to answer $first', async ({ firstToken }) => {
    let limit = 30;
    const provider = new Provider((open) => open < limit);
    void work(provider, { requests: 60, firstToken });
    await pass(MINUTE);
    limit = 100;
    await pass(20 * SECOND);
    expect(await provider.averageOpen(MINUTE)).toBeGreaterThan(98);
    limit = 10;
    await pass(30 * SECOND);
    const refused = provider.refused;
    expect(await provider.averageOpen(5 * MINUTE)).toBeGreaterThan(9.8);
    expect((provider.refused - refused) / 5).toBeLessThan(10);
  });

  it('answers whoever has asked first, also after a refusal', async () => {
    const provider = new Provider(atMost(30));
    const ended: number[] = [];
    for (let request = 0; request < 90; request += 1) void provider.ask().then(() => ended.push(request));
    await pass(MINUTE);
    expect(ended).toHaveLength(90);
    expect(Math.max(...ended.map((request, position) => position - request))).toBeLessThan(5);
  });

  it('first answers those that a person waits for', async () => {
    const provider = new Provider(atMost(30));
    void work(provider);
    await pass(30 * SECOND);
    let answered = false;
    void provider.ask({ background: false, ms: [100, 100] }).then(() => { answered = true; });
    await pass(2 * SECOND);
    expect(answered).toBe(true);
  });

  it('first lets those go on that have begun, and still has 30 to work on until the end', async () => {
    const provider = new Provider(atMost(30));
    const ends: number[] = [];
    const total = await timeOf(work(provider, { requests: 20, onEnd: (ms) => ends.push(ms) }));
    expect(ends[29]! / total).toBeLessThan(0.5);
    expect(provider.busyMs / (30 * total)).toBeGreaterThan(0.95);
  });

  it('is told how many wait, once they have to', async () => {
    const lines: RequestLine[] = [];
    const provider = new Provider(atMost(30), new RequestAdmission((line) => lines.push(line)));
    for (let request = 0; request < 40; request += 1) void provider.ask();
    await pass(200);
    expect(lines).toEqual([]);
    await pass(SECOND);
    expect(lines.at(-1)).toEqual({ atOnce: 30, open: 30, waiting: 10 });
  });
});

it.each([
  { percent: 5, slower: 1.05 },
  { percent: 30, slower: 1.3 },
])('hardly slows down when the provider refuses $percent % of the requests, however many are open', async ({ percent, slower }) => {
  const unlucky = (seed: number) => {
    const random = numbers(seed * 977);
    return () => random() * 100 >= percent;
  };
  let withoutLine = 0;
  let withLine = 0;
  for (let seed = 1; seed <= 6; seed += 1) {
    withoutLine += await timeOf(work(new Provider(unlucky(seed), null), { firstToken: 5 * SECOND, seed }));
    withLine += await timeOf(work(new Provider(unlucky(seed)), { firstToken: 5 * SECOND, seed }));
  }
  expect(withLine / withoutLine).toBeLessThan(slower);
});

describe('a provider that refuses everything', () => {
  it('is asked only now and then, and gets all requests again soon after it recovers', async () => {
    let down = false;
    const provider = new Provider(() => !down);
    void work(provider, { requests: 60 });
    await pass(30 * SECOND);
    down = true;
    await pass(20 * SECOND);
    expect(provider.open).toBe(0);
    const refused = provider.refused;
    await pass(MINUTE);
    expect(provider.refused - refused).toBeLessThan(10);
    down = false;
    await pass(25 * SECOND);
    expect(await provider.averageOpen(MINUTE)).toBeGreaterThan(110);
  });

  it('lets nobody wait for longer than a request asks again by itself when it has never answered', async () => {
    const provider = new Provider(() => false);
    const ended: Ending[] = [];
    for (let request = 0; request < 20; request += 1) void provider.ask().then((ending) => ended.push(ending));
    await pass(MINUTE);
    expect(ended).toEqual([]);
    await pass(90 * SECOND);
    expect(ended).toEqual(Array.from({ length: 20 }, () => 'given up'));
  });

  it.each([
    { work: 'writes a long answer', ms: [SECOND, 10 * MINUTE] as const },
    { work: 'has not begun with an answer', ms: [10 * MINUTE, SECOND] as const },
  ])('does not end the waits while it still $work', async ({ ms }) => {
    const provider = new Provider(atMost(1));
    const ended: Ending[] = [];
    for (let request = 0; request < 5; request += 1) {
      void provider.ask({ ms, background: request % 2 === 0 }).then((ending) => ended.push(ending));
    }
    await pass(52 * MINUTE);
    expect(ended).toEqual(Array.from({ length: 5 }, () => 'answered'));
  });

  it('gets every request of a subagent when it is back, even after an hour', async () => {
    let away = false;
    const provider = new Provider(() => !away);
    const working = work(provider, { agents: 20, requests: 10 });
    await pass(30 * SECOND);
    away = true;
    await pass(60 * MINUTE);
    expect(provider.open).toBe(0);
    away = false;
    await timeOf(working);
    expect(provider.sent - provider.refused).toBe(20 * 10);
  });

  it('ends the waits of subagents after the time that the user allows, but not while it works on something', async () => {
    let away = false;
    const provider = new Provider(() => !away, new RequestAdmission(undefined, () => 5 * MINUTE));
    void provider.ask({ ms: [SECOND, 20 * MINUTE] });
    await pass(2 * SECOND);
    away = true;
    const ended: Ending[] = [];
    for (let request = 0; request < 5; request += 1) void provider.ask().then((ending) => ended.push(ending));
    await pass(20 * MINUTE);
    expect(provider.open).toBe(0);
    await pass(4 * MINUTE);
    expect(ended).toEqual([]);
    await pass(2 * MINUTE);
    expect(ended).toEqual(Array.from({ length: 5 }, () => 'given up'));
  });

  it('is asked at once for what a person waits for, and again after the usual pauses', async () => {
    let down = true;
    const provider = new Provider(() => !down);
    for (let request = 0; request < 20; request += 1) void provider.ask();
    await pass(MINUTE);
    const refused = provider.refused;
    void provider.ask({ background: false });
    await pass(10 * SECOND);
    expect(provider.refused - refused).toBeGreaterThanOrEqual(4);
    expect(provider.refused - refused).toBeLessThanOrEqual(7);
    down = false;
    let ending: Ending | undefined;
    void provider.ask({ background: false, ms: [100, 0] }).then((result) => { ending = result; });
    await pass(ROUND_TRIP_MS + 100);
    expect(ending).toBe('answered');
  });
});

it('keeps no place for a request that is stopped while it waits', async () => {
  const provider = new Provider(atMost(1));
  void provider.ask({ ms: [SECOND, 24 * SECOND] });
  await pass(SECOND);
  const stop = new AbortController();
  const endings: Ending[] = [];
  void provider.ask({ signal: stop.signal }).then((ending) => endings.push(ending));
  void provider.ask({ ms: [SECOND, SECOND] }).then((ending) => endings.push(ending));
  await pass(19 * SECOND);
  stop.abort();
  await pass(0);
  expect(endings).toEqual(['stopped']);
  await expect(provider.ask({ signal: AbortSignal.abort() })).resolves.toBe('stopped');
  await pass(7 * SECOND);
  expect(endings).toEqual(['stopped', 'answered']);
});

it('takes no failure for a refusal that had another reason', async () => {
  const provider = new Provider(() => true);
  const broken: LlmErrorMessage = { kind: 'status', message: 'Internal server error.', statusCode: 500, ...NO_DETAILS };
  const lost: LlmErrorMessage = { kind: 'connection', message: 'Connection lost.', retryable: true };
  for (let request = 0; request < 20; request += 1) void provider.ask({ ms: [ROUND_TRIP_MS, 0], fails: request % 2 === 0 ? broken : lost });
  await pass(SECOND);
  for (let request = 0; request < 50; request += 1) void provider.ask();
  await pass(0);
  expect(provider.open).toBe(50);
});
