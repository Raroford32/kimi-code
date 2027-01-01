import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { deferred, nodeShellCommand, TIMEOUTS, until } from '@moonshot-ai/testkit/fixtures';
import { bash, call, held, httpError, say, type ScriptedStep } from '@moonshot-ai/testkit/model';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';

import { openTestAgent, permissionModeServices, realHostServices, useTestkitModel, type TestAgentContext } from '../../harness';

const model = useTestkitModel();

let session: TestAgentContext;
let workDir = '';

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'swarm-stopping-'));
  session = await openTestAgent(
    permissionModeServices('yolo'),
    await realHostServices(),
    { cwd: workDir, model: model(), initialConfig: { loopControl: { maxAttemptsPerStep: 1 }, task: { killGracePeriodMs: 2500 } } },
  );
  await session.rpc.enterSwarm({ trigger: 'manual' });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await session.dispose();
  for (const pid of started) if (isRunning(pid)) process.kill(pid, 'SIGKILL');
  started.clear();
  await rm(workDir, { recursive: true, force: true });
});

const started = new Set<number>();

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const part = (name: string, ...steps: ScriptedStep[]) => model().scriptFor(`Do ${name}.`, ...steps);

const command = (name: string, setup = '') => bash(nodeShellCommand(`
  ${setup}
  require('node:fs').writeFileSync(${JSON.stringify(`${name}.pid`)}, String(process.pid));
  setInterval(() => {}, 1000);
`));

async function pidOf(name: string): Promise<number> {
  const pid = await until(`the command of ${name}`, async () => {
    const written = Number(await readFile(join(workDir, `${name}.pid`), 'utf8').catch(() => ''));
    return written > 1 && written;
  });
  started.add(pid);
  return pid;
}

interface Told {
  readonly subagentId?: string;
  readonly description?: string;
  readonly info?: { readonly status?: string };
}

const told = (name: string) => session.allEvents.filter(({ type, event }) => type !== '[wire]' && event === name).map(({ args }) => args as Told);
const memberOf = (id: string | undefined) => Number(/#(\d+) /.exec(told('subagent.spawned').find(({ subagentId }) => subagentId === id)?.description ?? '')?.[1]);
const ends = () => ['completed', 'failed', 'cancelled']
  .flatMap((ending) => told(`subagent.${ending}`).map(({ subagentId }) => memberOf(subagentId)))
  .toSorted((one, other) => one - other);

it('cancelling the goal that started a swarm ends every subagent once, with its command and its model request, whatever it was doing', async () => {
  vi.stubEnv('KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY', '5');
  part('streaming', held('streaming', say(['Looking', ' around.']), 1));
  part('first', command('first'));
  part('second', command('second'));
  part('limited', held('refusal', httpError(429, { message: 'Slow down.' })));
  const lifecycle = session.get(IAgentLifecycleService);
  const create = lifecycle.create.bind(lifecycle);
  const launching = deferred();
  const launched = deferred();
  let created = 0;
  vi.spyOn(lifecycle, 'create').mockImplementation(async (options) => {
    created += 1;
    if (created === 5) {
      launching.resolve();
      await launched.promise;
    }
    return create(options);
  });
  await session.rpc.createGoal({ objective: 'Do the parts.' });
  model().script(call('AgentSwarm', {
    description: 'Do parts',
    prompt_template: 'Do {{item}}.',
    items: ['streaming', 'first', 'second', 'limited', 'launching', 'queued'],
  }));
  const ended = session.untilTurnEnd();
  await session.rpc.prompt({ input: [{ type: 'text', text: 'Start.' }] });
  const commands = [await pidOf('first'), await pidOf('second')];
  await launching.promise;
  model().hold('refusal').release();
  await until('the refused subagent to wait for its next try', () => told('subagent.suspended').length === 1);

  await session.rpc.cancelGoal({});
  await ended;
  await vi.waitFor(() => expect(commands.filter(isRunning)).toEqual([]), { timeout: TIMEOUTS.wait });
  launched.resolve();
  await vi.waitFor(() => expect(ends()).toEqual([1, 2, 3, 4, 5]), { timeout: TIMEOUTS.wait });

  expect(model().requests().slice(1).map(({ firstUserText, state }) => [firstUserText, state])).toEqual([
    ['Do streaming.', 'aborted'],
    ['Do first.', 'finished'],
    ['Do second.', 'finished'],
    ['Do limited.', 'failed'],
  ]);
  expect(told('task.started')).toHaveLength(4);
  expect(told('task.terminated').map(({ info }) => info?.status)).toEqual(['killed', 'killed', 'killed', 'killed']);
});

it('stopping the turn hands every report to the next one, even when a command does not exit in time', async () => {
  part('quick', say('The quick part is fine.'));
  part('stubborn', command('stubborn', "process.on('SIGTERM', () => {});"));
  model().script(call('AgentSwarm', { description: 'Do parts', prompt_template: 'Do {{item}}.', items: ['quick', 'stubborn'] }));
  let ended = session.untilTurnEnd();
  await session.rpc.prompt({ input: [{ type: 'text', text: 'Start.' }] });
  const pid = await pidOf('stubborn');
  await session.rpc.cancel({});
  await ended;

  model().script(say('Two subagents, one done.'));
  ended = session.untilTurnEnd();
  await session.rpc.prompt({ input: [{ type: 'text', text: 'How far did it get?' }] });
  await ended;
  const report = model().requests('main').at(-1)!.texts('tool').at(-1);
  expect(report).toContain('<summary>completed: 1, aborted: 1</summary>');
  expect(report).toMatch(/<subagent agent_id="[^"]+" item="quick" outcome="completed">The quick part is fine\.<\/subagent>/);
  expect(report).toMatch(/<subagent agent_id="[^"]+" item="stubborn" state="started" outcome="aborted">The user stopped this subagent\.<\/subagent>/);
  await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: TIMEOUTS.wait });
  expect(ends()).toEqual([1, 2]);
});
