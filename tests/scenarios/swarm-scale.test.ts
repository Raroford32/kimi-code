import { readFile } from 'node:fs/promises';

import { childProcessTree, describeProcess, gate, listProcesses, mergeKimiConfig, processTree, TIMEOUTS, until, writeKimiConfig } from '@moonshot-ai/testkit/fixtures';
import { KapProcess } from '@moonshot-ai/testkit/kap';
import { SwarmClient, swarmRows, type TaskFrame } from '@moonshot-ai/testkit/load';
import { bash, call, fakeModelConfig, httpError, say, type ModelRequest } from '@moonshot-ai/testkit/model';
import { homeFixtures, modelFixtures, type HomeFixtures, type ModelFixtures } from '@moonshot-ai/testkit/vitest';
import { expect, test as base } from 'vitest';

const test = base.extend<HomeFixtures & ModelFixtures>({ ...homeFixtures(), ...modelFixtures() });

const MEMBERS = 130;
const FAILS = 7;
const RATE_LIMITED = MEMBERS;
const ENDS_WHILE_AWAY = [20, 60, 100];
const STILL_RUNNING = [40, 80, 120];
const MODULES = Array.from({ length: MEMBERS }, (_, index) => `module-${index + 1}`);
const SWARM = call('AgentSwarm', { description: 'Check every module', prompt_template: 'Check {{item}} and report.', items: MODULES });
const LONG_COMMAND = 'sleep 987';

const memberOf = (request: ModelRequest): number => Number(/module-(\d+)\b/.exec(request.firstUserText)![1]);
const ranItsCommand = (request: ModelRequest): boolean => request.view.messages.some((message) => message.role === 'tool');
const reportOf = (member: number): string => `Report for module-${member}. ${'The retry in the loader holds the lock. '.repeat(50)}End of module-${member}.`;
const outcomeOf = (member: number): string => (member === FAILS ? 'failed' : 'completed');

const outcomes = (rows: Iterable<TaskFrame>): Record<string, string> =>
  Object.fromEntries([...rows].map((row) => [String(row.swarm_index), row.status === 'running' ? 'running' : (row.outcome ?? 'no outcome')]));
const expected = (running: readonly number[] = []): Record<string, string> =>
  Object.fromEntries(MODULES.map((_, index) => [String(index + 1), running.includes(index + 1) ? 'running' : outcomeOf(index + 1)]));
const counts = (value: Readonly<Record<string, unknown>> | undefined) =>
  value === undefined ? undefined : Object.fromEntries(['total', 'queued', 'running', 'suspended', 'completed', 'failed', 'aborted'].map((name) => [name, value[name]]));

test('a swarm of 130 accounts for every member, to the parent agent and to a page that was away for part of it', { timeout: 4 * TIMEOUTS.server }, async ({ testHome, model }) => {
  await model.listen();
  await writeKimiConfig(testHome.dataDir, mergeKimiConfig(fakeModelConfig(model), { defaultPermissionMode: 'yolo', loopControl: { max_attempts_per_step: 1 } }));
  const pageIsAway = gate();
  const pageIsBack = gate();
  let refusals = 0;
  model.script(SWARM, say('Every module is checked.'));
  model.lane('subagent').unscripted({
    reply: async (request) => {
      const member = memberOf(request);
      if (!ranItsCommand(request)) return bash(`echo "checked module-${member}"`);
      if (member === FAILS) return httpError(400, { message: 'module-7 cannot be checked' });
      if (member === RATE_LIMITED && refusals === 0) {
        refusals += 1;
        return httpError(429, { message: 'Too many requests' });
      }
      if (ENDS_WHILE_AWAY.includes(member)) await pageIsAway.wait();
      if (STILL_RUNNING.includes(member)) await pageIsBack.wait();
      return say(reportOf(member));
    },
  });
  const server = await KapProcess.start({ home: testHome });
  try {
    const { id: sessionId } = await server.createSession({ agentConfig: { swarm_mode: true } });
    const client = (): SwarmClient => new SwarmClient({ url: server.wsUrl, token: server.token, sessionId });
    const [observer, page, returning] = [client(), client(), client()];
    await observer.connect();
    await page.connect();
    await server.prompt(sessionId, 'Check every module.');
    const ended = (): number => [...observer.rows.values()].filter((row) => row.status === 'ended').length;

    await until('every member that nothing holds to end', () => ended() === MEMBERS - ENDS_WHILE_AWAY.length - STILL_RUNNING.length, { timeoutMs: 2 * TIMEOUTS.server });
    await page.disconnect();
    pageIsAway.open();
    await until('the members that end while the page is away', () => ended() === MEMBERS - STILL_RUNNING.length, { timeoutMs: TIMEOUTS.server });

    await returning.connect();
    await until('the page to show the swarm again', () => returning.swarmCalls.length === 1 && returning.lists.length === 1);
    expect(outcomes(returning.rows.values()), 'rows after the reconnect').toEqual(expected(STILL_RUNNING));
    expect(returning.lists[0]!.tasks, 'running members in task.list').toHaveLength(STILL_RUNNING.length);
    await expect.poll(() => counts(returning.swarmCalls[0]!.progress.at(-1)?.value), { timeout: TIMEOUTS.frame, message: 'progress after the reconnect' }).toEqual({
      total: MEMBERS, queued: 0, running: STILL_RUNNING.length, suspended: 0, completed: MEMBERS - STILL_RUNNING.length - 1, failed: 1, aborted: 0,
    });

    pageIsBack.open();
    await server.waitIdle(sessionId, { timeoutMs: TIMEOUTS.server });
    await until('both clients to see the turn end', () => observer.endedTurns === 1 && returning.endedTurns === 1);

    for (const [name, watching] of [['observer', observer], ['returning page', returning]] as const) {
      expect(outcomes(watching.rows.values()), `rows the ${name} ends with`).toEqual(expected());
    }
    const ends = observer.tasks.filter((task) => task.status === 'ended').map((task) => task.swarm_index);
    expect(ends.toSorted((left, right) => left! - right!), 'one ended frame for each member').toEqual(MODULES.map((_, index) => index + 1));

    const limited = observer.tasks.filter((task) => task.swarm_index === RATE_LIMITED);
    expect(limited.map(({ status, phase, attempt }) => ({ status, phase, attempt })), 'frames of the member the provider rate-limited').toEqual([
      { status: 'running', phase: 'working', attempt: undefined },
      { status: 'running', phase: 'suspended', attempt: 2 },
      { status: 'running', phase: 'working', attempt: 2 },
      { status: 'ended', phase: undefined, attempt: undefined },
    ]);
    expect(limited.map((task) => task.retry_at !== undefined), 'only the suspended frame says when the retry starts').toEqual([false, true, false, false]);

    const progress = observer.swarmCalls[0]!.progress.map(({ value }) => counts(value)!);
    expect(progress.filter(({ total, ...states }) => total !== MEMBERS || Object.values(states).reduce((sum: number, count) => sum + Number(count), 0) !== MEMBERS), 'progress whose states do not add up to the swarm').toEqual([]);
    expect(progress.at(-1), 'the last progress').toEqual({ total: MEMBERS, queued: 0, running: 0, suspended: 0, completed: MEMBERS - 1, failed: 1, aborted: 0 });

    const result = model.requests('main')[1]!.texts('tool').at(-1)!;
    expect(result).toContain(`<summary>completed: ${MEMBERS - 1}, failed: 1</summary>`);
    const rows = swarmRows(result);
    expect(rows.map(({ item, outcome }) => [item, outcome]), 'rows the parent agent reads').toEqual(MODULES.map((module, index) => [module, outcomeOf(index + 1)]));
    expect(new Set(rows.map((row) => row.agentId)).size, 'members with an agent id of their own').toBe(MEMBERS);
    expect(rows.some((row) => row.truncated), 'reports of this size do not all fit').toBe(true);
    const saved = await readFile(/^output_path: (.+)$/m.exec(result)![1]!, 'utf8');
    const incomplete = rows.filter((row, index) => index + 1 !== FAILS && !(row.truncated ? saved : row.body).includes(reportOf(index + 1)));
    expect(incomplete.map((row) => row.item), 'members without their whole report, in the row or in the saved result').toEqual([]);
  } finally {
    pageIsAway.open();
    pageIsBack.open();
    await server.close();
  }
});

test('cancelling the goal that started a swarm of 130 stops every member and the command it runs', { timeout: 4 * TIMEOUTS.server }, async ({ testHome, model }) => {
  await model.listen();
  await writeKimiConfig(testHome.dataDir, mergeKimiConfig(fakeModelConfig(model), { defaultPermissionMode: 'yolo' }));
  model.script(SWARM);
  model.lane('subagent').unscripted({ reply: bash(LONG_COMMAND) });
  const server = await KapProcess.start({ home: testHome, env: { KIMI_CODE_COMMAND_MIN_AVAILABLE_MEMORY_MB: '0' } });
  try {
    const { id: sessionId } = await server.createSession({ agentConfig: { swarm_mode: true } });
    const profile = `/api/v1/sessions/${sessionId}/profile`;
    await server.rest.post(profile, { agent_config: { goal_objective: 'Check every module.' } });
    await server.prompt(sessionId, 'Work on the goal.');
    const commands = async () => (await childProcessTree(server.pid)).filter((entry) => entry.command.includes(LONG_COMMAND));
    await until('every member to run its command', async () => new Set((await commands()).map((entry) => entry.group)).size === MEMBERS, { timeoutMs: 2 * TIMEOUTS.server, intervalMs: 250 });
    const started = await commands();

    await server.rest.post(profile, { agent_config: { goal_control: 'cancel' } });

    const survivors = async () => {
      const table = await listProcesses();
      return started.filter((command) => table.some((entry) => entry.pid === command.pid && entry.started === command.started)).map(describeProcess);
    };
    await expect.poll(survivors, { timeout: TIMEOUTS.server, interval: 250, message: 'commands left after the goal was cancelled' }).toEqual([]);
    await server.waitIdle(sessionId);
    expect(processTree(server.pid, await listProcesses()).filter((entry) => entry.command.includes(LONG_COMMAND)), 'commands started after the goal was cancelled').toEqual([]);
    expect(model.requests('subagent'), 'requests after the goal was cancelled').toHaveLength(MEMBERS);
  } finally {
    await server.close();
  }
});
