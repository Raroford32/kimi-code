import { call, held, httpError, say, type ScriptedStep } from '@moonshot-ai/testkit/model';
import { afterEach, expect, it, vi } from 'vitest';

import { IAgentTaskService } from '#/features/task/agent/task';

import { openTestAgent, useTestkitModel, type TestAgentContext, type TestAgentInput } from '../../harness';

const model = useTestkitModel();
const MINUTE = 60_000;
const slowDown = httpError(429, { message: 'Slow down.' });

let session: TestAgentContext;

afterEach(async () => {
  vi.useRealTimers();
  await session.dispose();
});

interface MemberTask {
  readonly taskId: string;
  readonly swarmIndex: number;
  readonly status: string;
  readonly stateReason?: string;
  readonly attempt?: number;
  readonly stopReason?: string;
}

const told = (): { readonly event: string; readonly info: MemberTask }[] => session.allEvents.flatMap(({ type, event, args }) =>
  type !== '[wire]' && event.startsWith('task.') ? [{ event, info: (args as { readonly info: MemberTask }).info }] : []);
const statesOf = (member: number) => told().filter(({ info }) => info.swarmIndex === member).map(({ event, info }) => [
  event.slice('task.'.length),
  event === 'task.terminated' ? info.status : info.stateReason === undefined ? 'working' : 'suspended',
  ...(info.attempt === undefined ? [] : [info.attempt]),
]);

/** Moves the clock by `atMost`, then only waits: the network runs in real time, and a clock far ahead of it makes requests time out. */
async function until(done: () => boolean, stepMs = 0, atMost = 4 * MINUTE): Promise<void> {
  const deadline = process.hrtime.bigint() + 10_000_000_000n;
  const lastStep = Date.now() + atMost;
  while (!done()) {
    if (process.hrtime.bigint() > deadline) throw new Error(`Waited too long: ${JSON.stringify(told())}`);
    await vi.advanceTimersByTimeAsync(Date.now() < lastStep ? stepMs : 0);
  }
}

const asked = (part: number) => model().requests().some(({ firstUserText }) => firstUserText === `Check part ${part}.`);

/** Runs a swarm of two: the provider rejects the first subagent, and the second one stays at work. */
async function suspendFirst(retries: readonly ScriptedStep[], ...inputs: TestAgentInput[]): Promise<{ readonly ended: Promise<unknown> }> {
  session = await openTestAgent({ initialConfig: { loopControl: { maxAttemptsPerStep: 1 } } }, ...inputs, { model: model() });
  await session.rpc.enterSwarm({ trigger: 'manual' });
  model().scriptFor('Check part 1.', held('reject 1', slowDown), ...retries);
  model().scriptFor('Check part 2.', held('part 2', say(['2 is fine', '']), 1));
  model().script(call('AgentSwarm', { description: 'Check parts', prompt_template: 'Check part {{item}}.', items: ['1', '2'] }));
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'], now: Date.now() });
  const ended = session.untilTurnEnd();
  await session.rpc.prompt({ input: [{ type: 'text', text: 'Check the parts.' }] });
  await until(() => asked(1));
  await until(() => asked(2), 1000, MINUTE);
  model().hold('reject 1').release();
  await until(() => statesOf(1).length === 2);
  return { ended };
}

const SUSPENDED = [['started', 'working'], ['updated', 'suspended', 2]];
const RETRYING = [...SUSPENDED, ['updated', 'working', 2]];

it('a subagent that waits for its retry is shown as suspended, and working again once the retry starts', async () => {
  const { ended } = await suspendFirst([held('reject 1 again', slowDown), say('1 is fine')]);
  expect(statesOf(1)).toEqual(SUSPENDED);
  const listed = session.get(IAgentTaskService).list(true) as readonly unknown[] as readonly MemberTask[];
  expect(listed.map(({ swarmIndex, status, stateReason, attempt }) => [swarmIndex, status, stateReason, attempt])).toEqual([
    [1, 'running', 'Provider rate limit; subagent requeued for retry.', 2],
    [2, 'running', undefined, undefined],
  ]);

  await until(() => statesOf(1).length === 3, 1000);
  expect(statesOf(1)).toEqual(RETRYING);
  model().hold('reject 1 again').release();
  model().script(say('Done.'));
  await until(() => statesOf(1).some(([event]) => event === 'terminated'), 1000);
  model().hold('part 2').release();
  await until(() => statesOf(2).some(([event]) => event === 'terminated'));
  await ended;

  expect(statesOf(1)).toEqual([...RETRYING, ['updated', 'suspended', 3], ['updated', 'working', 3], ['terminated', 'completed']]);
  expect(statesOf(2)).toEqual([['started', 'working'], ['terminated', 'completed']]);
  const saved = (await session.persistedWireRecords()).map(({ type }) => type).filter((type) => type.startsWith('task.'));
  expect(saved).toEqual(['task.started', 'task.started', 'task.terminated', 'task.terminated']);
});

it.each<{ readonly name: string; readonly retries: readonly ScriptedStep[]; readonly inputs?: TestAgentInput[]; readonly end: () => Promise<void>; readonly turnGoesOn: boolean; readonly states: readonly unknown[] }>([
  {
    name: 'the user stops the turn while it waits',
    retries: [],
    end: async () => { await session.rpc.cancel({}); },
    turnGoesOn: false,
    states: [...SUSPENDED, ['terminated', 'killed']],
  },
  {
    name: 'the user stops the turn during its retry',
    retries: [held('retry 1', say('too late'))],
    end: async () => {
      await until(() => statesOf(1).length === 3, 1000);
      await session.rpc.cancel({});
    },
    turnGoesOn: false,
    states: [...RETRYING, ['terminated', 'killed']],
  },
  {
    name: 'its retry fails for another reason',
    retries: [httpError(400, { message: 'Bad request.' })],
    end: () => until(() => statesOf(1).some(([event]) => event === 'terminated'), 1000),
    turnGoesOn: true,
    states: [...RETRYING, ['terminated', 'failed']],
  },
  {
    name: 'its retry runs out of time',
    retries: [held('retry 1', say('too late'))],
    inputs: [{ initialConfig: { loopControl: { maxAttemptsPerStep: 1 }, swarm: { timeoutMs: 5 * MINUTE } } }],
    end: () => until(() => statesOf(1).some(([event]) => event === 'terminated'), 1000, 9 * MINUTE),
    turnGoesOn: true,
    states: [...RETRYING, ['terminated', 'failed']],
  },
])('a suspended subagent ends exactly once when $name', async ({ retries, inputs = [], end, turnGoesOn, states }) => {
  const { ended } = await suspendFirst(retries, ...inputs);
  if (turnGoesOn) model().script(say('Done.'));
  await end();
  if (turnGoesOn) model().hold('part 2').release();
  await until(() => statesOf(2).some(([event]) => event === 'terminated'));
  await ended;
  await vi.advanceTimersByTimeAsync(10 * MINUTE);

  expect(statesOf(1)).toEqual(states);
  expect(statesOf(2).filter(([event]) => event === 'terminated')).toHaveLength(1);
  expect(session.get(IAgentTaskService).list(true)).toEqual([]);
});
