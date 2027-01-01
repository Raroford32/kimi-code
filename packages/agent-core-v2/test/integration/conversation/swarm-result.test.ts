import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { deferred } from '@moonshot-ai/testkit/fixtures';
import { call, say, type ScriptedStep } from '@moonshot-ai/testkit/model';
import { join } from 'pathe';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { SessionSwarmRunArgs, SessionSwarmRunResult, SessionSwarmTask } from '#/features/swarm/session/sessionSwarm';
import { HostFileSystem } from '#/index';

import {
  createCommandRunner,
  execEnvServices,
  homeDirServices,
  hostEnvironmentServices,
  openTestAgent,
  permissionModeServices,
  swarmServices,
  useTestkitModel,
  type TestAgentContext,
} from '../../harness';

const model = useTestkitModel();
const CONTEXT_WINDOW = 262_144;
const FREE_BEFORE_COMPACTION = CONTEXT_WINDOW - 50_000;

type Outcome = Omit<SessionSwarmRunResult, 'task'>;

let root: string;
let session: TestAgentContext;
let runSwarm: (args: SessionSwarmRunArgs) => Promise<readonly SessionSwarmRunResult[]>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'swarm-result-'));
  await mkdir(join(root, 'work'));
  vi.stubEnv('KIMI_CODE_HOME', join(root, 'home'));
  session = await openTestAgent(
    homeDirServices(join(root, 'home')),
    hostEnvironmentServices(join(root, 'home')),
    permissionModeServices('yolo'),
    execEnvServices({ hostFs: new HostFileSystem(), processRunner: createCommandRunner('') }),
    swarmServices((args) => runSwarm(args as SessionSwarmRunArgs) as never),
    { model: model(), cwd: join(root, 'work') },
  );
  session.configure({ modelCapabilities: { image_in: false, video_in: false, audio_in: false, thinking: false, tool_use: true, maxContextSize: CONTEXT_WINDOW } });
  await session.rpc.enterSwarm({ trigger: 'manual' });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await session.dispose();
  await rm(root, { recursive: true, force: true });
});

const settle = (tasks: readonly SessionSwarmTask[], outcome: (index: number) => Outcome): SessionSwarmRunResult[] =>
  tasks.map((task, index) => ({ task, ...outcome(index) }));
const reportOf = (index: number, lines: number): string =>
  Array.from({ length: lines }, (_, line) => `Subagent ${index}, finding ${line + 1}: the retry in src/loader.ts holds the lock.`).join('\n');
const swarmOf = (count: number) => call('AgentSwarm', {
  description: 'Check modules',
  prompt_template: 'Check {{item}}.',
  items: Array.from({ length: count }, (_, index) => `src/module-${index}.ts`),
});

async function ask(...steps: ScriptedStep[]): Promise<string> {
  const ended = session.untilTurnEnd();
  model().script(...steps);
  await session.rpc.prompt({ input: [{ type: 'text', text: 'Go on.' }] });
  await ended;
  return model().requests('main').at(-1)!.texts('tool').at(-1)!;
}

interface Row {
  readonly attributes: Readonly<Record<string, string>>;
  readonly report: string;
}

const rowsOf = (text: string): Row[] =>
  [...text.matchAll(/^<subagent ([^>]*)>([\s\S]*?)<\/subagent>$/gm)].map(([, attributes, report]) => ({
    attributes: Object.fromEntries([...attributes!.matchAll(/([a-z_]+)="([^"]*)"/g)].map(([, name, value]) => [name, value])),
    report: report!,
  }));
const savedPath = (text: string): string => /^output_path: (.+)$/m.exec(text)![1]!;

it('after a large swarm the model sees every subagent, and one Read returns the whole report of a cut one', async () => {
  const lineCounts = Array.from({ length: 127 }, (_, index) => (index % 3 === 0 ? 2 : 90));
  runSwarm = async ({ tasks }) => settle(tasks, (index) => index === 5
    ? { agentId: 'agent-5', status: 'failed', state: 'started', error: 'Subagent timed out.' }
    : { agentId: `agent-${index}`, status: 'completed', result: reportOf(index, lineCounts[index]!) });

  const text = await ask(swarmOf(127), say('Done.'));

  expect(text).toContain('<summary>completed: 126, failed: 1</summary>');
  const rows = rowsOf(text);
  expect(rows.map(({ attributes }) => [attributes['agent_id'], attributes['item'], attributes['outcome']])).toEqual(
    lineCounts.map((_, index) => [`agent-${index}`, `src/module-${index}.ts`, index === 5 ? 'failed' : 'completed']),
  );
  expect(rows.map(({ report }) => report)).toEqual(rows.map(({ attributes, report }, index) => {
    const full = index === 5 ? 'Subagent timed out.' : reportOf(index, lineCounts[index]!);
    return attributes['truncated'] === undefined ? full : `${full.slice(0, report.length - 1)}…`;
  }));
  const cut = rows.filter(({ attributes }) => attributes['truncated'] === 'true');
  expect(cut).toHaveLength(lineCounts.filter((lines, index) => lines === 90 && index !== 5).length);
  expect(Math.min(...cut.map(({ report }) => report.length))).toBeGreaterThan(1500);
  expect(session.tokenCounting.estimateText(text)).toBeLessThan(FREE_BEFORE_COMPACTION / 2);

  const [first, last] = cut.at(-1)!.attributes['lines']!.split('-').map(Number) as [number, number];
  const read = await ask(call('Read', { path: savedPath(text), line_offset: first, n_lines: last - first + 1 }), say('Done.'));
  const index = Number(cut.at(-1)!.attributes['agent_id']!.slice('agent-'.length));
  expect(read.split('<system>')[0]!.replaceAll(/^(?:Wall time: .*\n)?\d+\t/gm, '')).toBe(
    `<subagent agent_id="agent-${index}" item="src/module-${index}.ts" outcome="completed">${reportOf(index, 90)}</subagent>`,
  );
});

it('a report stays whole in a small swarm until the result passes the size of any other tool result', async () => {
  runSwarm = async ({ tasks }) => settle(tasks, (index) => ({ agentId: `agent-${index}`, status: 'completed', result: reportOf(index, 250) }));
  const text = await ask(swarmOf(2), say('Done.'));
  expect(rowsOf(text).map(({ report }) => report)).toEqual([reportOf(0, 250), reportOf(1, 250)]);
  expect(text).not.toContain('<full_reports>');
});

it('the less room the conversation has left, the shorter the reports, but never a missing row', async () => {
  runSwarm = async ({ tasks }) => settle(tasks, (index) => ({ agentId: `agent-${index}`, status: 'completed', result: reportOf(index, 90) }));
  const roomy = await ask(swarmOf(100), say('Done.'));
  await ask(say('x '.repeat(200_000)));
  const tight = await ask(swarmOf(100), say('Done.'));

  expect(rowsOf(roomy)).toHaveLength(100);
  expect(rowsOf(tight)).toHaveLength(100);
  expect(tight.length).toBeLessThan(roomy.length);
  expect(tight.length).toBeGreaterThan(45_000);
  expect(tight.length).toBeLessThanOrEqual(50_000 + 'Wall time: 0.000 seconds\n'.length);
});

it('a swarm of 1,000 still gives the model a row for each subagent within half of the free context', async () => {
  runSwarm = async ({ tasks }) => settle(tasks, (index) => ({ agentId: `agent-${index}`, status: 'completed', result: reportOf(index, 30) }));
  const text = await ask(swarmOf(1000), say('Done.'));
  const rows = rowsOf(text);
  expect(rows.map(({ attributes }) => attributes['agent_id'])).toEqual(Array.from({ length: 1000 }, (_, index) => `agent-${index}`));
  expect(rows.every(({ attributes }) => attributes['lines'] !== undefined)).toBe(true);
  expect(session.tokenCounting.estimateText(text)).toBeLessThan(FREE_BEFORE_COMPACTION / 2);
});

it('a swarm of 6,000 does not take more than half of the free context either, and the model sees all that did not finish', async () => {
  const failed = [3, 2_000, 5_999];
  runSwarm = async ({ tasks }) => settle(tasks, (index) => failed.includes(index)
    ? { agentId: `agent-${index}`, status: 'failed', state: 'started', error: 'Subagent timed out.' }
    : { agentId: `agent-${index}`, status: 'completed', result: reportOf(index, 30) });
  const text = await ask(swarmOf(6000), say('Done.'));
  const rows = rowsOf(text);
  expect(text).toContain('<summary>completed: 5997, failed: 3</summary>');
  expect(rows.length).toBeGreaterThan(1000);
  expect(rows.filter(({ attributes }) => attributes['outcome'] === 'failed').map(({ attributes }) => [attributes['index'], attributes['item']])).toEqual(failed.map((index) => [String(index + 1), `src/module-${index}.ts`]));
  expect(text).toContain(`<unlisted_subagents>completed: ${6000 - rows.length}. Their rows did not fit into this result.`);
  expect(session.tokenCounting.estimateText(text)).toBeLessThan(FREE_BEFORE_COMPACTION / 2);

  const saved = await readFile(savedPath(text), 'utf8');
  expect(saved).toContain(`<subagent agent_id="agent-5998" item="src/module-5998.ts" outcome="completed">${reportOf(5998, 30)}</subagent>`);
});

it('stopping a swarm hands the model the same bounded result', async () => {
  const started = deferred();
  runSwarm = ({ tasks }) => new Promise((resolve) => {
    tasks[0]!.signal!.addEventListener('abort', () => resolve(settle(tasks, (index) => index < 100
      ? { agentId: `agent-${index}`, status: 'completed', result: reportOf(index, 90) }
      : { agentId: `agent-${index}`, status: 'aborted', state: 'started', error: 'The user stopped this subagent.' })), { once: true });
    started.resolve();
  });
  const ended = session.untilTurnEnd();
  model().script(swarmOf(127));
  await session.rpc.prompt({ input: [{ type: 'text', text: 'Go on.' }] });
  await started.promise;
  await session.rpc.cancel({});
  await ended;

  const text = await ask(say('Stopped.'));
  expect(text).toContain('<summary>completed: 100, aborted: 27</summary>');
  expect(rowsOf(text).map(({ attributes }) => attributes['outcome'])).toEqual([
    ...Array.from({ length: 100 }, () => 'completed'), ...Array.from({ length: 27 }, () => 'aborted'),
  ]);
  expect(session.tokenCounting.estimateText(text)).toBeLessThan(FREE_BEFORE_COMPACTION / 2);
  expect(await readFile(savedPath(text), 'utf8')).toContain(reportOf(99, 90));
});

it('when the full reports cannot be saved, the model still gets every row and is told so', async () => {
  const tasks = join(root, 'home/sessions/test-workspace/test-session/agents/main');
  await mkdir(tasks, { recursive: true });
  await writeFile(join(tasks, 'tasks'), 'not a directory');
  runSwarm = async ({ tasks: members }) => settle(members, (index) => ({ agentId: `agent-${index}`, status: 'completed', result: reportOf(index, 90) }));

  const text = await ask(swarmOf(127), say('Done.'));
  const rows = rowsOf(text);
  expect(rows).toHaveLength(127);
  expect(rows.every(({ attributes }) => attributes['truncated'] === 'true' && attributes['lines'] === undefined)).toBe(true);
  expect(text).toContain('The full reports could not be saved to a file.');
  expect(text).not.toContain('output_path');
});
