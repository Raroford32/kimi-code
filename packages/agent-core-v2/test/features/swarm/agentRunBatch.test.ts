import { DEFAULT_TASK_STOP_GRACE_MS } from '@moonshot-ai/core/task/control';
import { deferred } from '@moonshot-ai/testkit/fixtures';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { abortError, userCancellationReason } from '#/_base/utils/abort';
import { APIProviderRateLimitError } from '#/features/providerCatalog/catalog/errors';
import {
  AgentRunBatch,
  type AgentRunAbandonedEvent,
  type AgentRunAttemptHandle,
  type AgentRunAttemptOptions,
  type AgentRunBatchOptions,
  type AgentRunResult,
} from '#/features/swarm/session/agentRunBatch';
import type { HostPressure } from '#/features/swarm/app/hostPressure';
import type { SessionSwarmTask } from '#/features/swarm/session/sessionSwarm';
import type { SwarmProgress } from '#/features/swarm/session/swarmProgress';

type Completion = Awaited<AgentRunAttemptHandle['completion']>;

interface Attempt {
  readonly member: number;
  readonly at: number;
  readonly signal: AbortSignal;
  /** The server has created the subagent, and what is left of its start only waits. */
  create(): void;
  /** The launch returns and the subagent is about to send its first request. */
  begin(): void;
  /** The model starts to answer. */
  answer(): void;
  /** The provider refuses a request, and the subagent asks again by itself. */
  throttle(): void;
  /** A request has to wait until the provider takes it, and is sent. */
  lineUp(): void;
  send(): void;
  finish(): void;
  /** The run ends with an error, by default because the provider refused every request. */
  refuse(error?: Error): void;
}

interface Swarm {
  readonly attempts: Attempt[];
  readonly started: number[];
  readonly suspended: { readonly member: number; readonly at: number; readonly attempt: number | undefined; readonly retryIn: number }[];
  readonly abandoned: AgentRunAbandonedEvent[];
  readonly settled: AgentRunResult<number>[];
  readonly result: Promise<AgentRunResult<number>[]>;
  launches(): [number, number][];
  latest(member: number): Attempt;
}

interface SwarmOptions extends AgentRunBatchOptions<number> {
  readonly signal?: AbortSignal;
  readonly memberSignal?: (member: number) => AbortSignal | undefined;
  readonly timeout?: number;
  /** How long the server needs to create a subagent. */
  readonly creationMs?: number;
  readonly holdStart?: (member: number) => boolean;
  readonly ignoresStop?: (member: number) => boolean;
  readonly onLaunch?: (attempt: Attempt) => void;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
});

const slowDown = (retryAfterMs?: number): Error => new APIProviderRateLimitError('Slow down.', null, retryAfterMs);

function run(size: number, options: SwarmOptions = {}): Swarm {
  const { memberSignal, timeout, creationMs = 0, holdStart, ignoresStop, onLaunch, ...batchOptions } = options;
  const startedAt = Date.now();
  const attempts: Attempt[] = [];
  const started: number[] = [];
  const suspended: Swarm['suspended'][number][] = [];
  const abandoned: AgentRunAbandonedEvent[] = [];
  const settled: AgentRunResult<number>[] = [];
  const tasks = Array.from({ length: size }, (_, index): SessionSwarmTask<number> => ({
    kind: 'spawn',
    data: index + 1,
    profileName: 'coder',
    parentToolCallId: 'call',
    prompt: `Check part ${index + 1}.`,
    description: `#${index + 1}`,
    swarmIndex: index + 1,
    runInBackground: false,
    plan: { profileName: 'coder', model: 'test-model' },
    signal: memberSignal?.(index + 1),
    timeout,
  }));
  const launch = async (
    member: number,
    { signal, onCreated, onReady, onModelAnswered, onModelRefused, onModelWait }: AgentRunAttemptOptions,
  ): Promise<AgentRunAttemptHandle> => {
    const start = deferred();
    const completion = deferred<Completion>();
    void completion.promise.catch(() => {});
    if (ignoresStop?.(member) !== true) {
      signal.addEventListener('abort', () => {
        start.reject(signal.reason as Error);
        completion.reject(signal.reason as Error);
      }, { once: true });
    }
    const attempt: Attempt = {
      member,
      at: Date.now() - startedAt,
      signal,
      create: () => onCreated?.(),
      begin: () => {
        start.resolve();
        onReady?.();
      },
      answer: () => onModelAnswered?.(),
      throttle: () => onModelRefused?.(),
      lineUp: () => onModelWait?.(true),
      send: () => onModelWait?.(false),
      finish: () => completion.resolve({ result: `${member} is fine` }),
      refuse: (error = slowDown()) => completion.reject(error),
    };
    attempts.push(attempt);
    if (holdStart?.(member) !== true) {
      if (creationMs > 0) setTimeout(attempt.begin, creationMs);
      else attempt.begin();
    }
    if (onLaunch !== undefined) queueMicrotask(() => onLaunch(attempt));
    await start.promise;
    return { agentId: `agent-${member}`, profileName: 'coder', completion: completion.promise };
  };
  const memberOf = (agentId: string) => Number(agentId.split('-')[1]);
  const result = new AgentRunBatch<number>(
    {
      spawn: (attempt) => launch(attempt.swarmIndex!, attempt),
      resume: (_agentId, attempt) => launch(attempt.swarmIndex!, attempt),
      retry: (agentId, attempt) => launch(memberOf(agentId), attempt),
      suspended: ({ agentId, attempt, retryAt }) =>
        suspended.push({ member: memberOf(agentId), at: Date.now() - startedAt, attempt, retryIn: retryAt! - Date.now() }),
      abandoned: (event) => abandoned.push(event),
    },
    tasks,
    { ...batchOptions, onStarted: (task) => started.push(task.data), onSettled: (outcome) => settled.push(outcome) },
  ).run();
  void result.catch(() => {});
  return {
    attempts,
    started,
    suspended,
    abandoned,
    settled,
    result,
    launches: () => attempts.map(({ at, member }) => [at, member]),
    latest: (member) => attempts.findLast((attempt) => attempt.member === member)!,
  };
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

const outcomes = (results: readonly AgentRunResult<number>[]) =>
  results.map(({ task, status, state, result, error }) => [task.data, status, ...(state === undefined ? [] : [state]), result ?? error]);

const TIMED_OUT = 'Subagent timed out.';
const STUCK = 'Subagent timed out. It did not stop within 5 s and may still be running.';
const STOPPED = 'The user stopped this subagent.';

describe('stopping a swarm', () => {
  it.each([
    ['an ordinary error', () => new Error('The parent failed.')],
    ['the end of a goal', () => abortError('Goal cancelled')],
    ['the user', () => userCancellationReason()],
  ])('reaches every one of 127 running subagents when the shared signal is aborted by %s', async (_, reasonOf) => {
    const tool = new AbortController();
    const swarm = run(127, { memberSignal: () => tool.signal, onLaunch: (attempt) => attempt.answer() });
    await pass(100_000);
    expect(swarm.attempts).toHaveLength(127);

    const reason = reasonOf();
    tool.abort(reason);
    await swarm.result.catch(() => {});

    expect(swarm.attempts.filter(({ signal }) => signal.reason !== reason).map(({ member }) => member)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('also reaches a subagent that is still being launched and leaves the others unstarted', async () => {
    const tool = new AbortController();
    const swarm = run(6, {
      warmsUp: true,
      launchIntervalMs: 700,
      memberSignal: () => tool.signal,
      holdStart: (member) => member === 4,
      onLaunch: (attempt) => attempt.answer(),
    });
    await pass(700 * 2);
    swarm.latest(3).refuse();
    await pass(0);
    expect(swarm.launches().map(([, member]) => member)).toEqual([1, 2, 3, 4]);

    const reason = new Error('The parent failed.');
    tool.abort(reason);
    await expect(swarm.result).rejects.toBe(reason);
    await pass(60_000);

    expect(swarm.attempts.map(({ member, signal }) => [member, signal.aborted])).toEqual([[1, true], [2, true], [3, false], [4, true]]);
    expect(swarm.abandoned).toMatchObject([{ agentId: 'agent-3', outcome: 'cancelled' }]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a subagent that does not stop when it is told to', () => {
  it('is given up after the grace period, so the next one gets its place, and what it sends later is ignored', async () => {
    const swarm = run(3, { maxConcurrency: 1, timeout: 1000, stopGraceMs: 5000, ignoresStop: (member) => member === 1 });
    await pass(5999);
    expect(swarm.launches()).toEqual([[0, 1]]);
    await pass(1);
    expect(swarm.launches()).toEqual([[0, 1], [6000, 2]]);

    swarm.latest(1).finish();
    swarm.latest(2).finish();
    await pass(0);
    swarm.latest(3).finish();

    expect(outcomes(await swarm.result)).toEqual([
      [1, 'failed', 'started', STUCK],
      [2, 'completed', '2 is fine'],
      [3, 'completed', '3 is fine'],
    ]);
    expect(swarm.settled.map(({ task }) => task.data)).toEqual([1, 2, 3]);
    expect(swarm.abandoned).toEqual([{ task: expect.objectContaining({ data: 1 }), agentId: 'agent-1', outcome: 'failed', error: STUCK }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is given up while it is still being launched, and does not count as started when the launch returns after all', async () => {
    const swarm = run(2, { maxConcurrency: 1, timeout: 1000, stopGraceMs: 5000, holdStart: (member) => member === 1, ignoresStop: (member) => member === 1 });
    await pass(6500);
    swarm.latest(2).finish();

    expect(outcomes(await swarm.result)).toEqual([[1, 'failed', 'not_started', STUCK], [2, 'completed', '2 is fine']]);
    swarm.latest(1).begin();
    swarm.latest(1).refuse(new Error('Too late.'));
    await pass(60_000);
    expect([swarm.started, swarm.abandoned]).toEqual([[2], []]);
  });

  it('is waited for without a limit when the grace period is 0', async () => {
    const swarm = run(2, { timeout: 1000, stopGraceMs: 0, ignoresStop: () => true });
    await pass(3_600_000);
    expect(swarm.settled).toEqual([]);
    for (const { member } of swarm.attempts) swarm.latest(member).refuse(new Error('Stopped at last.'));
    expect(outcomes(await swarm.result)).toEqual([[1, 'failed', 'started', TIMED_OUT], [2, 'failed', 'started', TIMED_OUT]]);
  });

  it('leaves the others working when the user stops only this one', async () => {
    const stops = new Map([1, 2].map((member) => [member, new AbortController()]));
    const swarm = run(2, { memberSignal: (member) => stops.get(member)!.signal, ignoresStop: (member) => member === 1, onLaunch: (attempt) => attempt.answer() });
    await pass(0);
    stops.get(1)!.abort(userCancellationReason());
    await pass(1000);
    expect(outcomes(swarm.settled)).toEqual([[1, 'aborted', 'started', STOPPED]]);
    swarm.latest(2).finish();
    expect(outcomes(await swarm.result)).toEqual([[1, 'aborted', 'started', STOPPED], [2, 'completed', '2 is fine']]);
  });

  it('is reported once as ended when the whole swarm fails', async () => {
    const tool = new AbortController();
    const swarm = run(3, { stopGraceMs: 5000, memberSignal: () => tool.signal, ignoresStop: (member) => member === 2, onLaunch: (attempt) => attempt.answer() });
    await pass(700);
    tool.abort(new Error('The parent failed.'));
    await expect(swarm.result).rejects.toThrow('The parent failed.');
    expect(swarm.abandoned).toEqual([]);
    await pass(5000);
    expect(swarm.abandoned).toMatchObject([{ agentId: 'agent-2', outcome: 'failed' }]);
    swarm.latest(2).refuse(new Error('Too late.'));
    await pass(60_000);
    expect(swarm.abandoned).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('the user gets every report soon after stopping a swarm, even while some subagents are still stopping', async () => {
  const tool = new AbortController();
  const swarm = run(4, { warmsUp: true, launchIntervalMs: 700, memberSignal: () => tool.signal, ignoresStop: (member) => member === 3, onLaunch: (attempt) => attempt.answer() });
  await pass(700);
  swarm.latest(1).finish();
  await pass(0);
  tool.abort(userCancellationReason());
  await pass(DEFAULT_TASK_STOP_GRACE_MS - 1);

  expect(outcomes(swarm.settled).toSorted()).toEqual([
    [1, 'completed', '1 is fine'],
    [2, 'aborted', 'started', STOPPED],
    [3, 'aborted', 'started', STOPPED],
    [4, 'aborted', 'not_started', STOPPED],
  ]);
  await swarm.result;
  expect(vi.getTimerCount()).toBe(0);
});

const MINUTE = 60_000;
const lastLaunchOf = (swarm: Swarm) => swarm.attempts.at(-1)!.at;
const answerAfter = (ms: number) => (attempt: Attempt) => {
  setTimeout(() => attempt.answer(), ms);
};

describe('the start of a large swarm', () => {
  it.each([127, 1000, 5000])('takes no longer than the server needs to create %i subagents, of which only a few are under way at once', async (size) => {
    let underWay = 0;
    let most = 0;
    const swarm = run(size, {
      holdStart: () => true,
      onLaunch: (attempt) => {
        most = Math.max(most, underWay += 1);
        // The server has one thread, so the more are under way, the longer each of them takes.
        setTimeout(() => {
          underWay -= 1;
          attempt.begin();
        }, 20 * underWay);
      },
    });
    await pass(size * 20);
    expect(swarm.attempts).toHaveLength(size);
    expect(most).toBeLessThan(20);
  });

  it.each([{ latency: 2 }, { latency: 9 }, { latency: 60 }])('waits for the first answer where the provider has a cache to fill, but for no longer than 10 s, here with one that takes $latency s', async ({ latency }) => {
    const swarm = run(1000, { warmsUp: true, onLaunch: answerAfter(latency * 1000) });
    await pass(MINUTE);
    expect(swarm.launches()).toEqual([[0, 1], ...Array.from({ length: 999 }, (_, index) => [Math.min(latency, 10) * 1000, index + 2])]);
  });

  it('goes on while the subagents that the server has created wait for something else before they begin', async () => {
    const swarm = run(127, { holdStart: () => true, onLaunch: (attempt) => { setTimeout(attempt.create, 20); } });
    await pass(127 * 20);
    expect(swarm.attempts).toHaveLength(127);
    expect(swarm.started).toEqual([]);
  });

  it.each([1, 40])('is held up only for moments by %i that the server cannot create', async (stuck) => {
    const swarm = run(127, { creationMs: 20, holdStart: (member) => member <= stuck });
    await pass(6000);
    expect(swarm.attempts).toHaveLength(127);
    expect(swarm.started).toHaveLength(127 - stuck);
  });

  it('is fixed when the user sets an interval, and 0 is the same as none', async () => {
    const fixed = run(127, { warmsUp: true, launchIntervalMs: 700, creationMs: 5000, onLaunch: (attempt) => attempt.answer() });
    await pass(2 * MINUTE);
    expect(fixed.launches()).toEqual([[0, 1], ...Array.from({ length: 126 }, (_, index) => [index * 700, index + 2])]);

    const [unset, zero] = [undefined, 0].map((launchIntervalMs) => run(127, { launchIntervalMs, creationMs: 20 }));
    await pass(127 * 20);
    expect(zero!.attempts).toHaveLength(127);
    expect(zero!.launches()).toEqual(unset!.launches());
  });

  it('fills a freed place at once when the user limits how many run', async () => {
    const swarm = run(4, { warmsUp: true, maxConcurrency: 2, launchIntervalMs: 700 });
    await pass(10_000);
    swarm.latest(1).finish();
    await pass(0);
    await pass(5000);
    swarm.latest(2).finish();
    await pass(0);
    expect(swarm.launches()).toEqual([[0, 1], [10_000, 2], [10_700, 3], [15_000, 4]]);
  });

  it('does not depend on the clock of the machine being set back', async () => {
    const swarm = run(5, { launchIntervalMs: 200 });
    await pass(400);
    expect(swarm.attempts).toHaveLength(3);
    vi.setSystemTime(Date.now() - 60 * MINUTE);
    await pass(400);
    expect(swarm.attempts).toHaveLength(5);
  });

  it('launches nothing more while a stop is still reaching the queued subagents', async () => {
    const tool = new AbortController();
    const swarm = run(200, { memberSignal: () => tool.signal, maxConcurrency: 50, launchIntervalMs: 0, onLaunch: (attempt) => attempt.answer() });
    await pass(1000);
    expect(swarm.attempts).toHaveLength(50);
    tool.abort(userCancellationReason());
    expect((await swarm.result).map(({ status }) => status)).toEqual(Array.from({ length: 200 }, () => 'aborted'));
    expect(swarm.attempts).toHaveLength(50);
  });
});

describe('a rate limit', () => {
  const SINGLED_OUT = 'Slow down. (gave up: the provider kept refusing this subagent while it answered others)';
  /** The others get an answer after two seconds and need half a minute. */
  const refuseAlways = (refused: (attempt: Attempt) => boolean) => (attempt: Attempt) => {
    if (refused(attempt)) {
      setTimeout(() => attempt.refuse(slowDown(3000)), 1);
      return;
    }
    setTimeout(() => attempt.answer(), 2000);
    setTimeout(() => attempt.finish(), 30_000);
  };
  const firstLaunches = (swarm: Swarm): readonly number[] => [...new Map(swarm.attempts.toReversed().map(({ member, at }) => [member, at])).values()];

  const refuseFirst = (refused: (attempt: Attempt) => boolean) => {
    const seen = new Set<number>();
    return (attempt: Attempt) => {
      if (refused(attempt) && !seen.has(attempt.member)) {
        seen.add(attempt.member);
        attempt.refuse();
        return;
      }
      attempt.answer();
      attempt.finish();
    };
  };

  it('seen once early on costs a swarm of 127 six seconds', async () => {
    const swarm = run(127, { warmsUp: true, onLaunch: refuseFirst(({ member }) => member === 1) });
    await pass(6000);
    expect((await swarm.result).map(({ status }) => status)).toEqual(Array.from({ length: 127 }, () => 'completed'));
    expect(swarm.attempts).toHaveLength(128);
    expect(swarm.suspended).toEqual([{ member: 1, at: 0, attempt: 2, retryIn: 3000 }]);
  });

  it('that a running subagent waits out by itself does not keep the others from starting', async () => {
    const swarm = run(127, { onLaunch: (attempt) => (attempt.member === 1 ? attempt.answer() : attempt.throttle()) });
    await pass(1000);
    expect(swarm.attempts).toHaveLength(127);
    expect(swarm.suspended).toEqual([]);
  });

  it('that costs a subagent its turn slows down the start of the others until they get answers', async () => {
    const swarm = run(8, { launchIntervalMs: 100, onLaunch: ({ member, answer }) => { if (member !== 2) answer(); } });
    await pass(200);
    expect(swarm.attempts).toHaveLength(3);
    swarm.latest(2).refuse();
    await pass(MINUTE);
    expect(swarm.launches().slice(3)).toEqual([[3200, 2], [6200, 4], [7700, 5], [8450, 6], [8550, 7], [8650, 8]]);
  });

  it('that applies to everybody is waited out, however long it takes, with a try at least once a minute', async () => {
    let open = false;
    const swarm = run(3, {
      onLaunch: (attempt) => {
        if (open) {
          attempt.answer();
          attempt.finish();
          return;
        }
        attempt.refuse();
      },
    });
    await pass(122 * MINUTE);
    const tries = swarm.attempts.filter(({ member }) => member === 3).map(({ at }) => at);
    expect(tries.length).toBeGreaterThan(115);
    expect(Math.max(...tries.slice(1).map((at, index) => at - tries[index]!))).toBeLessThanOrEqual(MINUTE + 6000);
    expect(swarm.suspended.filter(({ member }) => member === 1).slice(0, 8).map(({ attempt }) => attempt)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
    expect(swarm.settled).toEqual([]);
    open = true;
    await pass(2 * MINUTE);
    expect((await swarm.result).map(({ status }) => status)).toEqual(['completed', 'completed', 'completed']);
  });

  it.each([1, 10])('that the provider applies to subagent %i for good does not keep the others from starting and finishing', async (refused) => {
    const swarm = run(127, { warmsUp: true, onLaunch: refuseAlways(({ member }) => member === refused) });
    await pass(2 * MINUTE);
    expect(new Set(swarm.attempts.map(({ member }) => member)).size).toBe(127);
    expect(Math.max(...firstLaunches(swarm))).toBeLessThan(35_000);
    expect(swarm.settled.filter(({ status }) => status === 'completed')).toHaveLength(126);
    await pass(5 * MINUTE);
    expect((await swarm.result)[refused - 1]).toMatchObject({ status: 'failed', state: 'started', error: SINGLED_OUT });
  });

  it('that the provider applies to some subagents for good ends them once the others have finished', async () => {
    const refused = [1, 41, 81, 121];
    const swarm = run(127, { onLaunch: refuseAlways(({ member }) => refused.includes(member)) });
    await pass(3 * MINUTE);
    const failed = (await swarm.result).filter(({ status }) => status !== 'completed');
    expect(failed.map(({ task, error }) => [task.data, error])).toEqual(refused.map((member) => [member, SINGLED_OUT]));
    expect(swarm.abandoned.map(({ agentId, outcome }) => [agentId, outcome]).toSorted()).toEqual([['agent-1', 'failed'], ['agent-121', 'failed'], ['agent-41', 'failed'], ['agent-81', 'failed']]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('on how many may work at once lets each subagent wait until another one makes room', async () => {
    let working = 0;
    const swarm = run(20, {
      onLaunch: (attempt) => {
        if (working === 3) {
          attempt.refuse(slowDown(1000));
          return;
        }
        working += 1;
        attempt.answer();
        setTimeout(() => {
          working -= 1;
          attempt.finish();
        }, 10 * MINUTE);
      },
    });
    await pass(75 * MINUTE);
    expect((await swarm.result).map(({ status }) => status)).toEqual(Array.from({ length: 20 }, () => 'completed'));
  });

  it('that the provider applies to some subagents for good is tried again without end when the user sets a retry budget of 0', async () => {
    const swarm = run(127, { retryBudgetMs: 0, onLaunch: refuseAlways(({ member }) => member <= 2) });
    await pass(60 * MINUTE);
    expect(swarm.settled).toHaveLength(125);
    expect(swarm.attempts.at(-1)!.at).toBeGreaterThan(59 * MINUTE);
  });

  it('is waited out for as long as the provider asks', async () => {
    let refused = false;
    const swarm = run(3, {
      launchIntervalMs: 100,
      onLaunch: (attempt) => {
        if (attempt.member === 2 && !refused) {
          refused = true;
          attempt.refuse(slowDown(20_000));
          return;
        }
        attempt.answer();
      },
    });
    await pass(MINUTE);
    expect(swarm.launches()).toEqual([[0, 1], [100, 2], [20_100, 2], [21_600, 3]]);
    expect(swarm.suspended).toEqual([{ member: 2, at: 100, attempt: 2, retryIn: 20_000 }]);
  });

  it('that lasts an hour for one subagent does not hold the others for longer than a minute', async () => {
    let refused = false;
    const swarm = run(5, {
      warmsUp: true,
      onLaunch: (attempt) => {
        if (attempt.member === 1 && !refused) {
          refused = true;
          attempt.refuse(slowDown(60 * MINUTE));
          return;
        }
        attempt.answer();
      },
    });
    await pass(61 * MINUTE);
    expect(swarm.launches()).toEqual([[0, 1], [60_000, 2], [61_500, 3], [62_250, 4], [62_250, 5], [60 * MINUTE, 1]]);
  });

  it('that one subagent never gets past does not hold the others once they get answers', async () => {
    const swarm = run(100, {
      onLaunch: (attempt) => {
        if (attempt.member !== 2) {
          attempt.answer();
          return;
        }
        attempt.throttle();
        const again = setInterval(() => attempt.throttle(), 30_000);
        attempt.signal.addEventListener('abort', () => clearInterval(again));
      },
    });
    await pass(3 * MINUTE);
    expect(swarm.attempts).toHaveLength(100);
    expect(lastLaunchOf(swarm)).toBeLessThan(65_000);
  });

  it('on how many requests are open at once does not use up the time of the subagents that wait for their turn', async () => {
    const swarm = run(3, { timeout: MINUTE, onLaunch: (attempt) => attempt.answer() });
    await pass(10_000);
    swarm.latest(1).lineUp();
    swarm.latest(2).lineUp();
    await pass(45_000);
    swarm.latest(2).send();
    await pass(49_999);
    expect(outcomes(swarm.settled)).toEqual([[3, 'failed', 'started', TIMED_OUT]]);
    await pass(1);
    expect(outcomes(swarm.settled).slice(1)).toEqual([[2, 'failed', 'started', TIMED_OUT]]);
    await pass(60 * MINUTE);
    swarm.latest(1).send();
    await pass(49_999);
    expect(swarm.settled).toHaveLength(2);
    await pass(1);
    expect((await swarm.result)[0]).toMatchObject({ status: 'failed', error: TIMED_OUT });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('counts from the start again after the subagent made progress', async () => {
    const swarm = run(2);
    await pass(0);
    swarm.latest(1).refuse();
    await pass(3000);
    swarm.latest(1).refuse();
    await pass(6000);
    swarm.latest(1).answer();
    swarm.latest(1).refuse();
    expect(swarm.suspended).toHaveLength(2);
    await pass(0);
    expect(swarm.suspended.map(({ retryIn }) => retryIn)).toEqual([3000, 6000, 3000]);
  });

  it('ends a subagent whose retry budget is used up, and tells why', async () => {
    const swarm = run(2, { retryBudgetMs: 30_000, onLaunch: (attempt) => (attempt.member === 1 ? attempt.refuse() : attempt.answer()) });
    await pass(5 * MINUTE);
    const gaveUp = 'Slow down. (gave up: the retry budget of 30 s is used up)';
    expect(outcomes(swarm.settled)).toEqual([[1, 'failed', 'started', gaveUp]]);
    expect(swarm.abandoned).toMatchObject([{ agentId: 'agent-1', outcome: 'failed', error: gaveUp }]);
    expect(swarm.attempts.filter(({ member }) => member === 1).map(({ at }) => at)).toEqual([0, 3000, 9000, 21_000]);
    swarm.latest(2).finish();
    await swarm.result;
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { budget: 30_000, launches: [0], settled: [[1, 'failed', 'started', 'Slow down. (gave up: the retry budget of 30 s is used up)']] },
    { budget: 0, launches: [0, 33_000], settled: [] },
  ])('with a retry budget of $budget ms counts a request that waited in line until it was given up', async ({ budget, launches, settled }) => {
    const swarm = run(2, {
      retryBudgetMs: budget,
      onLaunch: (attempt) => {
        if (attempt.member === 2) return attempt.answer();
        attempt.lineUp();
        setTimeout(attempt.refuse, 30_000);
      },
    });
    await pass(MINUTE);
    expect(outcomes(swarm.settled)).toEqual(settled);
    expect(swarm.attempts.filter(({ member }) => member === 1).map(({ at }) => at)).toEqual(launches);
  });

  it('never asks for a timer longer than the platform can keep', async () => {
    const delays = vi.spyOn(globalThis, 'setTimeout');
    const swarm = run(2, { retryMaxDelayMs: 0, onLaunch: (attempt) => attempt.refuse() });
    await pass(400 * 24 * 60 * MINUTE);
    expect(swarm.attempts.length).toBeGreaterThan(40);
    expect(Math.max(...delays.mock.calls.map(([, delay]) => delay ?? 0))).toBeLessThanOrEqual(0x7fffffff);
  });
});

function pressure() {
  let tell: ((pressure: HostPressure) => void) | undefined;
  return {
    watch: (listener: (pressure: HostPressure) => void) => {
      tell = listener;
      return { dispose: () => { tell = undefined; } };
    },
    set: (pressure: HostPressure) => tell?.(pressure),
    get watched() {
      return tell !== undefined;
    },
  };
}

describe('a server close to its limits', () => {
  it('lets no more subagents start until it has room again, then all at full speed, and leaves the running ones alone', async () => {
    const hostPressure = pressure();
    const swarm = run(1000, { hostPressure, creationMs: 20, onLaunch: (attempt) => attempt.answer() });
    await pass(100);
    hostPressure.set('full');
    await pass(0);
    const before = swarm.attempts.length;
    expect(before).toBeLessThan(100);
    await pass(10 * MINUTE);
    expect(swarm.attempts).toHaveLength(before);
    expect(swarm.attempts.some(({ signal }) => signal.aborted)).toBe(false);
    hostPressure.set('none');
    await pass(1000 * 20);
    expect(swarm.attempts).toHaveLength(1000);
  });

  it('still finishes a swarm, one subagent at a time if need be', async () => {
    const hostPressure = pressure();
    let most = 0;
    let running = 0;
    const swarm = run(20, {
      hostPressure,
      warmsUp: true,
      onLaunch: (attempt) => {
        most = Math.max(most, running += 1);
        attempt.answer();
        setTimeout(() => {
          running -= 1;
          attempt.finish();
        }, 5000);
      },
    });
    hostPressure.set('full');
    await pass(10 * MINUTE);
    expect((await swarm.result).every(({ status }) => status === 'completed')).toBe(true);
    expect(most).toBe(1);
    expect(hostPressure.watched).toBe(false);
  });

  it('gives the place of a subagent that ended to the next one, and takes one place away with each reading that finds too little memory', async () => {
    const hostPressure = pressure();
    const swarm = run(30, { hostPressure, launchIntervalMs: 0, maxConcurrency: 10, onLaunch: (attempt) => attempt.answer() });
    await pass(0);
    const running = () => swarm.attempts.length - swarm.settled.length;
    const finishOne = async () => {
      swarm.attempts.find(({ member }) => !swarm.settled.some(({ task }) => task.data === member))!.finish();
      await pass(0);
    };
    expect(running()).toBe(10);
    hostPressure.set('full');
    await finishOne();
    expect(running()).toBe(9);
    for (let ended = 0; ended < 5; ended += 1) await finishOne();
    expect(running()).toBe(9);
    hostPressure.set('full');
    await finishOne();
    expect(running()).toBe(8);
    hostPressure.set('none');
    await pass(0);
    expect(running()).toBe(10);
  });

  it('keeps as many subagents running as there were when it began to react late, for as long as that lasts', async () => {
    const hostPressure = pressure();
    const swarm = run(1000, {
      hostPressure,
      creationMs: 20,
      onLaunch: (attempt) => {
        attempt.answer();
        setTimeout(() => attempt.finish(), 5000);
      },
    });
    const running = () => swarm.attempts.length - swarm.settled.length;
    await pass(10);
    const before = running();
    expect(before).toBeLessThan(100);
    for (let seconds = 0; seconds < 30; seconds += 1) {
      hostPressure.set('slow');
      await pass(1000);
      expect(running()).toBeLessThanOrEqual(before);
    }
    expect(swarm.settled.length).toBeGreaterThanOrEqual(before * 4);
    hostPressure.set('none');
    await pass(3000);
    expect(running()).toBeGreaterThan(before);
  });

  it('is not watched any more when the swarm is stopped by its own first report', async () => {
    let watchers = 0;
    const batch = new AbortController();
    const swarm = run(3, {
      signal: batch.signal,
      onProgress: () => batch.abort(userCancellationReason()),
      hostPressure: {
        watch: (listener) => {
          watchers += 1;
          listener('full');
          return { dispose: () => { watchers -= 1; } };
        },
      },
    });
    await swarm.result;
    expect(watchers).toBe(0);
  });

  it.each([['fails', () => new Error('The parent failed.')], ['is stopped', () => userCancellationReason()]])('is not watched any more once the swarm %s', async (_, reasonOf) => {
    const hostPressure = pressure();
    const tool = new AbortController();
    const swarm = run(3, { hostPressure, memberSignal: () => tool.signal });
    expect(hostPressure.watched).toBe(true);
    tool.abort(reasonOf());
    await swarm.result.catch(() => {});
    expect(hostPressure.watched).toBe(false);
  });
});

describe('the progress of a swarm', () => {
  function follow(size: number, options: SwarmOptions = {}) {
    const reports: (SwarmProgress & { readonly at: number })[] = [];
    const startedAt = Date.now();
    const swarm = run(size, {
      ...options,
      onProgress: (progress) => {
        const { total, queued, running, suspended, completed, failed, aborted } = progress;
        expect(queued + running + suspended + completed + failed + aborted).toBe(total);
        reports.push({ ...progress, at: Date.now() - startedAt, nextAttemptAt: progress.nextAttemptAt === undefined ? undefined : progress.nextAttemptAt - startedAt });
      },
    });
    const latest = () => {
      const { total: _total, at: _at, ...rest } = reports.at(-1)!;
      return Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== 0 && value !== undefined));
    };
    return { swarm, reports, latest };
  }

  it('says what runs, what waits, why and until when', async () => {
    const hostPressure = pressure();
    const { swarm, latest } = follow(6, { hostPressure, warmsUp: true, maxConcurrency: 3, launchIntervalMs: 700 });
    expect(latest()).toEqual({ queued: 5, running: 1, waitReason: 'launch_pacing', nextAttemptAt: 10_000 });
    swarm.latest(1).answer();
    expect(latest()).toEqual({ queued: 4, running: 2, waitReason: 'launch_pacing', nextAttemptAt: 700 });
    await pass(700);
    expect(latest()).toEqual({ queued: 3, running: 3, waitReason: 'concurrency_limit' });
    swarm.latest(2).lineUp();
    swarm.latest(3).lineUp();
    expect(latest()).toEqual({ queued: 3, running: 3, waitingForModel: 2, waitReason: 'concurrency_limit' });
    swarm.latest(2).send();
    swarm.latest(3).send();
    swarm.latest(1).finish();
    await pass(0);
    expect(latest()).toEqual({ queued: 3, running: 2, completed: 1, waitReason: 'launch_pacing', nextAttemptAt: 1400 });
    hostPressure.set('full');
    await pass(0);
    expect(latest()).toEqual({ queued: 3, running: 2, completed: 1, waitReason: 'low_memory' });
    hostPressure.set('filling');
    await pass(0);
    expect(latest()).toEqual({ queued: 3, running: 2, completed: 1, waitReason: 'low_memory' });
    hostPressure.set('slow');
    await pass(0);
    expect(latest()).toEqual({ queued: 3, running: 2, completed: 1, waitReason: 'host_pressure' });
    hostPressure.set('none');
    swarm.latest(2).refuse();
    await pass(0);
    expect(latest()).toEqual({ queued: 3, running: 1, suspended: 1, completed: 1, waitReason: 'rate_limit', nextAttemptAt: 3700, lastError: 'Slow down.' });
    swarm.latest(3).refuse(new Error('Crashed.'));
    await pass(0);
    expect(latest()).toEqual({ queued: 3, suspended: 1, completed: 1, failed: 1, waitReason: 'rate_limit', nextAttemptAt: 3700, lastError: 'Slow down.' });
  });

  it('has no wait once everything has started, and ends with every subagent accounted for', async () => {
    const { swarm, latest, reports } = follow(40, { onLaunch: (attempt) => attempt.answer() });
    await pass(1000);
    expect(latest()).toEqual({ running: 40 });
    for (const attempt of swarm.attempts) attempt.finish();
    await swarm.result;
    expect(latest()).toEqual({ completed: 40 });
    expect(new Set(reports.map(({ at: _at, ...report }) => JSON.stringify(report))).size).toBe(reports.length);
  });

  it.each([
    { how: 'the user stops it', reason: () => userCancellationReason(), ending: { completed: 1, aborted: 5 } },
    { how: 'the user cancels the goal it belongs to', reason: () => abortError('Goal cancelled', { cause: userCancellationReason() }), ending: { completed: 1, aborted: 5 } },
    { how: 'it fails', reason: () => new Error('The parent failed.'), ending: { completed: 1, failed: 5 } },
  ])('counts the unfinished subagents when $how', async ({ reason, ending }) => {
    const tool = new AbortController();
    const { swarm, latest } = follow(6, { memberSignal: () => tool.signal, launchIntervalMs: 700, onLaunch: (attempt) => attempt.answer() });
    await pass(700);
    swarm.latest(1).finish();
    await pass(0);
    tool.abort(reason());
    await swarm.result.catch(() => {});
    expect(latest()).toEqual(ending);
  });

  it('keeps the time of the next attempt right when the clock of the machine changes', async () => {
    const startedAt = Date.now();
    const { swarm, latest } = follow(2);
    await pass(1000);
    vi.setSystemTime(Date.now() + 60 * MINUTE);
    swarm.latest(1).refuse();
    await pass(0);
    expect(latest()).toMatchObject({ waitReason: 'rate_limit', nextAttemptAt: Date.now() - startedAt + 3000 });
    expect(swarm.suspended[0]!.retryIn).toBe(3000);
  });
});
