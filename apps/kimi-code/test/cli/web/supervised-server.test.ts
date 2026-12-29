import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { getPriority, totalmem } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  childProcessTree,
  createTestHome,
  kimiCliCommand,
  kimiCliEnv,
  kimiServiceStubs,
  mergeKimiConfig,
  TestProcess,
  TIMEOUTS,
  until,
  writeKimiConfig,
  type TestHome,
} from '@moonshot-ai/testkit/fixtures';
import { KapProcess } from '@moonshot-ai/testkit/kap';
import { bash, call, fakeModelConfig, say, type FakeModel } from '@moonshot-ai/testkit/model';
import { modelFixtures, type ModelFixtures } from '@moonshot-ai/testkit/vitest';
import { afterEach, beforeEach, describe, expect, test as base, vi } from 'vitest';

import { serverMemoryBytes } from '#/cli/sub/web/heap-limit';

const test = base.extend<ModelFixtures>(modelFixtures());
const MIB = 1024 * 1024;
const LIVE_HEAP = `data:text/javascript,${encodeURIComponent(`
  if (process.env.KIMI_CODE_SUPERVISED_SERVER !== undefined) {
    globalThis.live = [];
    (function grow() {
      for (let index = 0; index < 20_000; index++) globalThis.live.push({ index, text: 'item ' + index });
      setImmediate(grow);
    })();
  }
`)}`;
const PROBE = `node -p 'JSON.stringify({ heap: v8.getHeapStatistics().heap_size_limit, options: process.env.NODE_OPTIONS ?? null, own: Object.keys(process.env).filter((name) => name.includes("SUPERVISED")) })'`;

const systemEndsProcessesWithSignals = process.platform !== 'win32';

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('the server behind `kimi web`', { timeout: 3 * TIMEOUTS.server }, () => {
  let home: TestHome;
  let started: TestProcess | undefined;

  beforeEach(async () => {
    home = await createTestHome('supervised-server');
  });

  afterEach(async () => {
    if (started?.exit() === undefined) await started?.forceKill();
    started = undefined;
    await home.remove();
  });

  const log = (): Promise<string> => readFile(join(home.dataDir, 'logs', 'kimi-code.log'), 'utf8').catch(() => '');
  const heapLimitMb = (): Promise<number> => until('the server to log its heap limit', async () => {
    const bytes = /heap_limit_bytes=(\d+)/.exec(await log())?.[1];
    return bytes === undefined ? undefined : Number(bytes) / MIB;
  });

  async function startWeb(env: Readonly<Record<string, string | undefined>> = {}, { imports = [], before = [] }: { readonly imports?: readonly string[]; readonly before?: readonly string[] } = {}): Promise<{ readonly web: TestProcess; readonly server: number }> {
    const command = kimiCliCommand();
    const web = TestProcess.start({
      label: 'kimi web',
      command: { ...command, imports: [...(command.imports ?? []), ...imports] },
      args: [...before, 'web', '--port', '0', '--no-open'],
      cwd: home.workspace,
      env: kimiCliEnv(home, { FORCE_COLOR: '0', KIMI_LOG_LEVEL: 'info', ...env }),
      logDir: home.root,
      fetchStubs: kimiServiceStubs(),
    });
    started = web;
    await web.waitForLine((line) => /^\s*Local:\s+http:\/\/127\.0\.0\.1:\d+/.test(line));
    return { web, server: registeredServer() };
  }

  function registeredServer(): number {
    const instances = join(home.dataDir, 'server', 'instances');
    const [registration] = readdirSync(instances).filter((name) => name.endsWith('.json'));
    return (JSON.parse(readFileSync(join(instances, registration!), 'utf8')) as { readonly pid: number }).pid;
  }

  async function runInSession(server: KapProcess, model: FakeModel, command: string): Promise<string> {
    const { id } = await server.createSession();
    model.script(bash(command), say('done'));
    await server.prompt(id, 'Run it.');
    await server.waitIdle(id);
    return model.requests('main').at(-1)!.view.messages.findLast((message) => message.role === 'tool')!.text.replace(/^Wall time: .*\n/, '');
  }

  async function configure(model: FakeModel): Promise<void> {
    await model.listen();
    await writeKimiConfig(home.dataDir, mergeKimiConfig(fakeModelConfig(model), { defaultPermissionMode: 'yolo' }));
  }

  test('may use half of the memory it has, and gives a node that a command starts neither that limit nor its Node options', async ({ model }) => {
    await configure(model);
    const server = await KapProcess.start({ home, env: { KIMI_LOG_LEVEL: 'info', NODE_OPTIONS: '--stack-trace-limit=17' } });
    try {
      const output = JSON.parse((await runInSession(server, model, PROBE)).split('\n').find((line) => line.startsWith('{'))!) as { readonly heap: number };

      expect(await heapLimitMb()).toBeGreaterThanOrEqual(Math.floor(serverMemoryBytes() / 2 / MIB));
      expect(output).toEqual({
        heap: Number(execFileSync(process.execPath, ['-p', 'v8.getHeapStatistics().heap_size_limit'], { env: { PATH: process.env['PATH'] }, encoding: 'utf8' })),
        options: '--stack-trace-limit=17',
        own: [],
      });
    } finally {
      await server.close();
    }
  });

  test.for([
    { given: 'a limit in NODE_OPTIONS', env: { NODE_OPTIONS: '--max-old-space-size=700' }, limit: 700 },
    { given: 'the setting, next to NODE_OPTIONS', env: { NODE_OPTIONS: '--max-old-space-size=700', KIMI_CODE_SERVER_MAX_HEAP_MB: '900' }, limit: 900 },
  ])('keeps the heap limit the user chose with $given', async ({ env, limit }) => {
    await startWeb(env);

    const actual = await heapLimitMb();

    expect(actual).toBeGreaterThanOrEqual(limit);
    expect(actual).toBeLessThan(limit + 200);
  });

  test('has the larger heap limit when options come before the command, as an alias puts them', async () => {
    const { web } = await startWeb({}, { before: ['--yolo'] });

    expect(await heapLimitMb()).toBeGreaterThanOrEqual(Math.floor(serverMemoryBytes() / 2 / MIB));

    process.kill(web.pid, 'SIGTERM');
    await expect(web.closed).resolves.toEqual({ code: 0, signal: null });
  });

  test('refuses a heap limit that is not a number before it starts anything', async () => {
    const command = kimiCliCommand();
    started = TestProcess.start({ label: 'kimi web', command, args: ['web', '--port', '0', '--no-open'], cwd: home.workspace, env: kimiCliEnv(home, { KIMI_CODE_SERVER_MAX_HEAP_MB: '8G' }), logDir: home.root });

    await expect(started.closed).resolves.toEqual({ code: 1, signal: null });

    expect(started.stderrTail()).toBe('KIMI_CODE_SERVER_MAX_HEAP_MB must be a non-negative integer, got "8G".\n');
  });

  test('says that it ran out of memory and which setting helps, on the terminal and in the log', async () => {
    const { web } = await startWeb({ KIMI_CODE_SERVER_MAX_HEAP_MB: '400' }, { imports: [LIVE_HEAP] });

    const exit = await web.closed;

    expect(exit).toEqual({ code: 134, signal: null });
    const larger = Math.floor(1.5 * Number(/reached its limit of (\d+) MB/.exec(web.stderrTail())?.[1]));
    const advice = larger * MIB > 0.8 * serverMemoryBytes()
      ? 'This machine has no memory for a higher limit. Run fewer subagents at once by setting KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY.'
      : `To give it more memory, set a higher limit: KIMI_CODE_SERVER_MAX_HEAP_MB=${larger} kimi web`;
    expect(web.stderrTail()).toContain(`${advice}\nYour sessions are saved. Start the server again to continue them.\nLog: ${join(home.dataDir, 'logs', 'kimi-code.log')}\n`);
    expect(await log()).toMatch(/ERROR kimi server stopped unexpectedly {2}reason=heap_limit heapUsedMb=\d+ heapLimitMb=\d+ pid=\d+ uptimeS=\d+\n/);
    expect(readdirSync(join(home.dataDir, 'server')).filter((name) => name.startsWith('out-of-memory'))).toEqual([]);
  });

  test.skipIf(!systemEndsProcessesWithSignals)('says that another program ended it, and stops with that exit status', async () => {
    const { web, server } = await startWeb();

    process.kill(server, 'SIGKILL');

    await expect(web.closed).resolves.toEqual({ code: 137, signal: null });
    expect(web.stderrTail()).toContain('Kimi server stopped: another program ended it (SIGKILL).\nYour sessions are saved.');
    expect(await log()).toMatch(/ERROR kimi server stopped unexpectedly {2}reason=killed pid=\d+/);
  });

  test.skipIf(!systemEndsProcessesWithSignals)('stops in order, once, when a signal reaches the whole process group', async () => {
    const { web, server } = await startWeb();

    process.kill(-web.pid, 'SIGTERM');

    await expect(web.closed).resolves.toEqual({ code: 0, signal: null });
    expect(web.stderrTail()).toBe('');
    expect(isRunning(server)).toBe(false);
    expect(readdirSync(join(home.dataDir, 'server', 'instances'))).toEqual([]);
  });

  test.skipIf(!systemEndsProcessesWithSignals)('does not go on alone after `kimi web` itself was killed', async () => {
    const { web, server } = await startWeb();

    process.kill(web.pid, 'SIGKILL');

    await vi.waitFor(() => expect(isRunning(server)).toBe(false), { timeout: TIMEOUTS.wait });
    expect(readdirSync(join(home.dataDir, 'server', 'instances'))).toEqual([]);
    expect(await log()).toContain('WARN  kimi web ended without stopping its server; the server stops now');
  });

  test.skipIf(!systemEndsProcessesWithSignals)('ends even if a cleanup step hangs after `kimi web` itself was killed', async () => {
    const web = TestProcess.start({
      label: 'kimi web',
      command: { ...kimiCliCommand('source'), entry: fileURLToPath(new URL('./fixtures/supervised-with-hanging-hook.ts', import.meta.url)) },
      args: ['web'],
      cwd: home.workspace,
      env: kimiCliEnv(home, { FORCE_COLOR: '0' }),
      logDir: home.root,
      fetchStubs: kimiServiceStubs(),
    });
    started = web;
    await web.waitForLine((line) => line.startsWith('Local: '));
    const server = registeredServer();

    process.kill(web.pid, 'SIGKILL');

    try {
      await vi.waitFor(() => expect(isRunning(server)).toBe(false), { timeout: TIMEOUTS.server });
    } finally {
      if (isRunning(server)) process.kill(server, 'SIGKILL');
    }
  });

  test.skipIf(process.platform !== 'linux')('runs commands below its own priority, unless told not to, and stops them when it is killed', async ({ model }) => {
    await configure(model);
    const probe = 'nice; cat /proc/self/oom_score_adj; sh -c nice';
    const normal = await KapProcess.start({ home, env: { KIMI_CODE_SERVER_COMMAND_PRIORITY: 'normal' } });
    try {
      await expect(runInSession(normal, model, probe)).resolves.toBe(`${getPriority()}\n${readFileSync('/proc/self/oom_score_adj', 'utf8').trim()}\n${getPriority()}\n`);
    } finally {
      await normal.close();
    }
    const low = await KapProcess.start({ home });
    let commands: readonly number[] = [];
    try {
      const helper = / __start_commands$/;
      await until('the command helper, before there is a command', async () => ((await childProcessTree(low.pid)).some(({ command }) => helper.test(command)) ? true : undefined));
      await until('the helper to start the commands', async () => (helper.test((await runInSession(low, model, `tr '\\0' ' ' </proc/$PPID/cmdline`)).trimEnd()) ? true : undefined));
      await expect(runInSession(low, model, probe)).resolves.toBe('19\n1000\n19\n');
      const { id } = await low.createSession();
      model.script(bash('sleep 611 & sleep 612; wait'));
      await low.prompt(id, 'Wait.');
      commands = await until('both commands to run', async () => {
        const found = (await childProcessTree(low.pid)).filter(({ command }) => /^sleep 61[12]$/.test(command)).map(({ pid }) => pid);
        return found.length === 2 ? found : undefined;
      });
      const server = (await childProcessTree(low.pid)).find(({ command }) => command === 'kimi-code')!.pid;

      process.kill(server, 'SIGKILL');

      await vi.waitFor(() => expect(commands.filter(isRunning)).toEqual([]), { timeout: TIMEOUTS.wait });
    } finally {
      for (const pid of commands.filter(isRunning)) process.kill(pid, 'SIGKILL');
      await low.crash().catch(() => {});
    }
  });

  test.skipIf(!systemEndsProcessesWithSignals)('opens a session whose swarm was cut off by a kill, with whole records, and resumes its members', async ({ model }) => {
    await configure(model);
    const items = Array.from({ length: 12 }, (_, index) => `item-${index}`);
    const first = await KapProcess.start({ home, env: { KIMI_CODE_SWARM: '1', KIMI_CODE_COMMAND_MIN_AVAILABLE_MEMORY_MB: '0' } });
    let id: string;
    try {
      ({ id } = await first.createSession());
      model.script(call('AgentSwarm', { description: 'Work on items', prompt_template: 'Work on {{item}}.', items }));
      model.lane('subagent').script(...items.map(() => bash({ command: 'echo started; sleep 613', description: 'long work' })));
      await first.prompt(id, 'Start the swarm.');
      await until('every member to run its command', async () => {
        const running = (await childProcessTree(first.pid)).filter(({ command }) => command === 'sleep 613');
        return running.length === items.length ? true : undefined;
      }, { timeoutMs: 2 * TIMEOUTS.server });
    } finally {
      await first.crash();
    }

    const files = readdirSync(join(home.dataDir, 'sessions'), { recursive: true, encoding: 'utf8' });
    const journals = files.filter((file) => file.endsWith('.jsonl'));
    expect(journals.length).toBeGreaterThanOrEqual(items.length + 1);
    for (const file of journals) {
      const lines = readFileSync(join(home.dataDir, 'sessions', file), 'utf8').split('\n');
      expect(lines.at(-1), `the last line of ${file} is complete`).toBe('');
      for (const line of lines.slice(0, -1)) expect(() => JSON.parse(line) as unknown, `a record of ${file}`).not.toThrow();
    }
    expect(files.filter((file) => /\.tmp(?:\.|-|$)/.test(file))).toEqual([]);

    const second = await KapProcess.start({ home, env: { KIMI_CODE_SWARM: '1' } });
    try {
      const socket = await second.connect();
      await socket.subscribe(id);
      expect(socket.turns(id)).toMatchObject([{ status: 'ended', items: [{ type: 'user_message', text: 'Start the swarm.' }, { type: 'tool_call', name: 'AgentSwarm' }] }]);
      const members = journals.map((file) => basename(dirname(file))).filter((agent) => agent !== 'main');
      expect(members).toHaveLength(items.length);

      model.script(call('AgentSwarm', { description: 'Finish the items', resume_agent_ids: Object.fromEntries(members.map((member) => [member, 'Finish your item.'])) }), say('All items are finished.'));
      model.lane('subagent').script(...members.map(() => say('finished')));
      await second.prompt(id, 'Continue.');
      await second.waitIdle(id);

      expect(model.requests('main').at(-1)!.texts('tool').join('\n')).toContain(`<summary>completed: ${items.length}</summary>`);
      const resumed = model.requests('subagent').slice(-items.length);
      expect(resumed.map((request) => request.firstUserText).toSorted()).toEqual(items.map((item) => `Work on ${item}.`).toSorted());
    } finally {
      await second.close();
    }
  });
});

test('leaves room for the commands: half of a machine is less than the whole', () => {
  expect(serverMemoryBytes()).toBeLessThanOrEqual(totalmem());
});
