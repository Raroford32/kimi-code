import { deferred } from '@moonshot-ai/testkit/fixtures';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ILogService } from '#/_base/log/log';
import { userCancellationReason } from '#/_base/utils/abort';
import { BashParserService } from '#/app/bashParser/bashParserService';
import type { AdmittedCommand, CommandRequest, OutOfMemoryKill } from '#/app/commandAdmission/commandAdmission';
import { CommandAdmissionService } from '#/app/commandAdmission/commandAdmissionService';
import type { IConfigService } from '#/app/config/config';
import type { IHostProcessService } from '#/os/interface/hostProcess';

import { stubLog } from '../../_base/log/stubs';
import { FOR_EACH_CPU, Machine, MB, TICK_MS, type Work } from './machine';

const parser = new BashParserService();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

interface Options {
  /** Keeps some memory free when left out. */
  readonly task?: { commandMinAvailableMemoryMb?: number };
  readonly measurable?: boolean;
  readonly commandCpus?: readonly number[];
  readonly log?: ILogService;
}

function open(machine: Machine, options: Options = {}) {
  const { measurable = true, commandCpus, log = stubLog() } = options;
  const { task = { commandMinAvailableMemoryMb: Math.min(machine.totalMb * 0.15, 6144) } } = options;
  const config = { get: (section: string) => (section === 'task' ? task : undefined) } as unknown as IConfigService;
  const processes = {
    agentCommandCpus: commandCpus,
    moveProcesses: (pids: readonly number[], cpus: readonly number[]) => machine.moveProcesses(pids, cpus),
  } as unknown as IHostProcessService;
  const service = new CommandAdmissionService(config, parser, log, processes, {
    readMemory: () => (measurable ? [{ availableBytes: machine.totalMb * MB - machine.usedBytes, totalBytes: machine.totalMb * MB }] : []),
    readOutOfMemoryKills: () => machine.kills,
    measureSessions: async (leaders) => machine.look(leaders),
    parallelism: machine.cores,
    readIdleMs: () => (measurable ? machine.idleMs : undefined),
  });
  const started: string[] = [];
  const waited: string[] = [];
  const kills: (OutOfMemoryKill & { readonly command: string })[] = [];
  const running = new Map<string, { readonly pid: number; readonly admitted: AdmittedCommand }>();

  const run = async (work: Work, request: Partial<CommandRequest> = {}): Promise<number> => {
    const { command, background = false, readOnly = false } = work;
    const admitted = await service.admit({ command, background, readOnly, fromUser: false, signal: new AbortController().signal, onWait: () => waited.push(command), ...request });
    started.push(command);
    return new Promise((resolve) => {
      const pid = machine.run(work, (exitCode) => {
        running.delete(command);
        const kill = admitted.ended(exitCode);
        if (kill !== undefined) kills.push({ ...kill, command });
        resolve(exitCode);
      }, admitted.cpus);
      running.set(command, { pid, admitted });
      admitted.started(pid);
    });
  };
  /** Long enough for a command to tell that it waits, and too short for a look at the running ones. */
  const settle = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(250);
  };
  const pass = (seconds: number): Promise<void> => letPass(machine, seconds);
  const swarm = (members: number, work: (member: number) => readonly Work[], onEnd?: (work: Work, seconds: number) => void): Promise<number> =>
    runSwarm(machine, members, work, run, onEnd);
  return { service, run, pass, settle, swarm, started, waited, kills, running };
}

/** How long the same commands take on a machine that keeps no CPU idle, where no command waits and workers start for free. */
async function idealSeconds(cores: number, members: number, work: (member: number) => readonly Work[], onEnd?: (work: Work, seconds: number) => void): Promise<number> {
  const machine = new Machine(cores, Number.POSITIVE_INFINITY, 0);
  machine.ideal = true;
  const freeWorkers = (part: Work): Work => ({ ...part, workerS: 0, next: part.next === undefined ? undefined : freeWorkers(part.next) });
  return runSwarm(machine, members, work, (next) => new Promise((resolve) => {
    machine.run(freeWorkers(next), resolve);
  }), onEnd);
}

/** Lets each member run its commands one after another, and returns the seconds until all have ended. */
async function runSwarm(
  machine: Machine,
  members: number,
  work: (member: number) => readonly Work[],
  run: (work: Work) => Promise<number>,
  onEnd: (work: Work, seconds: number) => void = () => {},
): Promise<number> {
  const startedAt = performance.now();
  let left = members;
  for (let member = 0; member < members; member += 1) {
    void (async () => {
      for (const next of work(member)) {
        if (next.afterS !== undefined) {
          const over = deferred();
          setTimeout(over.resolve, next.afterS * 1000);
          await over.promise;
        }
        const askedAt = performance.now();
        await run(next);
        onEnd(next, (performance.now() - askedAt) / 1000);
      }
      left -= 1;
    })();
  }
  while (left > 0) await letPass(machine, 1);
  return (performance.now() - startedAt) / 1000;
}

async function letPass(machine: Machine, seconds: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  for (let ms = 0; ms < seconds * 1000; ms += TICK_MS) {
    machine.tick();
    await vi.advanceTimersByTimeAsync(TICK_MS);
  }
}

const median = (values: readonly number[]): number => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;
const range = (count: number): number[] => Array.from({ length: count }, (_, index) => index);
const compile = (member: number): Work => ({ command: `perl tools/compile.pl m${String(member)} 4 300`, cpuS: 4, mb: 308 });
const suite = (mb: number, command = 'cd /repo && pnpm test 2>&1 | tail -40'): Work => ({ command, cpuS: 20, mb, growS: 10 });
const small = (command = 'git add a.ts'): Work => ({ command, cpuS: 0.05, mb: 10 });

describe('unless the user wants memory to stay free, every command', () => {
  const build: Work = { command: 'cargo build', cpuS: 10_000, threads: FOR_EACH_CPU, mb: 300, neverEnds: true };

  it.each([
    { what: 'without the setting', task: {} },
    { what: 'with 0', task: { commandMinAvailableMemoryMb: 0 } },
  ])('starts at once on all CPUs, however many run and however little memory is left, $what', async ({ task }) => {
    const machine = new Machine(128, 512_000, 511_900);
    const look = vi.spyOn(machine, 'look');
    const { run, settle, started, waited, running } = open(machine, { task, commandCpus: range(124) });
    for (let member = 0; member < 2000; member += 1) void run({ ...build, command: `cargo build -p crate-${String(member)}`, background: member % 2 === 0 });
    await settle();
    expect([started.length, waited]).toEqual([2000, []]);
    expect([...running.values()].filter(({ admitted }) => admitted.cpus !== undefined)).toEqual([]);
    expect([look.mock.calls.length, vi.getTimerCount()]).toEqual([0, 0]);
  });

  it('says so when the system killed it for lack of memory, and whether others ran beside it', async () => {
    const machine = new Machine(128, 512_000, 4000);
    const { run, pass, kills, running } = open(machine, { task: {} });
    for (const command of ['one', 'two']) void run({ ...build, command });
    await pass(1);
    for (const command of ['one', 'two']) {
      machine.kills += 1;
      machine.end(running.get(command)!.pid, 137);
    }
    expect(kills).toEqual([{ command: 'one', usedBytes: undefined, alone: false }, { command: 'two', usedBytes: undefined, alone: true }]);
  });

  it('that waits starts as soon as the user no longer wants that', async () => {
    const task: { commandMinAvailableMemoryMb?: number } = { commandMinAvailableMemoryMb: 2000 };
    const { run, pass, started, running } = open(new Machine(128, 64_000, 62_500), { task, commandCpus: range(124) });
    for (const command of ['one', 'two', 'three']) void run({ ...build, command });
    await pass(1);
    expect(started).toEqual(['one']);
    task.commandMinAvailableMemoryMb = undefined;
    await pass(1);
    expect(started).toEqual(['one', 'two', 'three']);
    expect([running.get('two')!.admitted.cpus, running.get('three')!.admitted.cpus]).toEqual([undefined, undefined]);
  });
});

describe('commands that need more memory together than there is', () => {
  it('all finish, about as fast as the cores allow', async () => {
    const machine = new Machine(4, 4096, 700);
    const { swarm, started } = open(machine);
    const seconds = await swarm(127, (member) => [compile(member), compile(member), compile(member)]);
    expect(machine.kills).toBe(0);
    expect(started).toHaveLength(381);
    expect(seconds).toBeLessThan((381 * 4) / 4 * 1.05);
  });

  it('do not all start before anybody knows what a new command takes', async () => {
    const machine = new Machine(16, 16_000, 2500);
    const { run, pass, swarm } = open(machine);
    for (const command of ['pnpm -v', 'pnpm install', 'python3 check.py']) void run(small(command));
    await pass(1);
    await swarm(127, () => [suite(1500)]);
    expect(machine.kills).toBe(0);
  });

  it.each([
    { kind: 'a script', known: 'python3 check.py', heavy: 'python3 train.py' },
    { kind: 'a script of the package manager', known: 'npm run lint', heavy: 'npm run build' },
  ])('are not taken for small ones because $kind of the same program was small', async ({ known, heavy }) => {
    const machine = new Machine(16, 16_000, 2500);
    const { swarm } = open(machine);
    await swarm(30, () => [small(known), suite(1500, heavy)]);
    expect(machine.kills).toBe(0);
  });

  it.each([
    { why: 'they get little CPU time', count: 60, machine: new Machine(1, 64_000, 2500), work: { command: 'pnpm build', cpuS: 12, mb: 1500, growS: 10 } },
    { why: 'they grow slowly', count: 40, machine: new Machine(4, 16_000, 2500), work: { command: 'python3 train.py', cpuS: 400, mb: 1500, growS: 100 } },
  ])('are not taken for small ones because $why', async ({ count, machine, work }) => {
    await open(machine).swarm(count, () => [work]);
    expect(machine.kills).toBe(0);
  });

  it.each([
    { why: 'builds with nothing to do ended before anybody looked at them', known: ['cargo build', 'cargo build', 'cargo build'] },
    { why: 'builds failed at once', known: Array.from({ length: 60 }, () => 'cargo build --broken') },
  ])('are not taken for small ones because $why', async ({ known }) => {
    const machine = new Machine(16, 64_000, 4000);
    const { run, pass, swarm, running } = open(machine);
    for (const command of known) {
      void run({ ...small(command), neverEnds: true });
      await pass(0.1);
      machine.end(running.get(command)!.pid, command.endsWith('broken') ? 1 : 0);
    }
    await swarm(60, () => [{ command: 'cargo build', cpuS: 20, mb: 2000, growS: 10 }]);
    expect(machine.kills).toBe(0);
  });

  it('leave room for one that already takes more than others of its kind did, because it is likely to go on growing', async () => {
    const { run, pass, settle, waited } = open(new Machine(4, 16_000, 2500));
    void run(small('pnpm test'));
    void run({ command: 'pnpm build', cpuS: 1, mb: 7000 });
    await pass(3);
    void run({ command: 'pnpm test', cpuS: 20, mb: 5000, growS: 10 });
    await pass(5);
    void run({ command: 'pnpm build', cpuS: 1, mb: 7000 });
    await settle();
    expect(waited).toEqual(['pnpm build']);
  });

  it('start fewer at once after the system killed one of them, and more again after each one that ends', async () => {
    const machine = new Machine(16, 16_000, 2500);
    const { run, pass, kills, running, started, waited } = open(machine);
    const serve = (index: number): Work => ({ command: `serve-${String(index)}`, cpuS: 0.1, mb: 50, neverEnds: true });
    for (let index = 0; index < 8; index += 1) void run(serve(index));
    await pass(1);
    machine.kills += 1;
    machine.end(running.get('serve-0')!.pid, 137);
    expect(kills).toEqual([{ command: 'serve-0', usedBytes: 50 * MB, alone: false }]);
    void run(serve(8));
    machine.end(running.get('serve-1')!.pid, 0);
    machine.end(running.get('serve-2')!.pid, 0);
    await pass(1);
    expect([started.length, waited]).toEqual([8, ['serve-8']]);
    machine.end(running.get('serve-3')!.pid, 0);
    await pass(1);
    expect(started.at(-1)).toBe('serve-8');
  });
});

describe('commands that need more CPU time together than there is', () => {
  const plenty = 10_000_000;
  const test = (cpuS: number, threads = 1, command = 'pnpm test'): Work => ({ command, cpuS, mb: 100, threads });

  it.each([
    { cores: 4, members: 127, threads: 8 },
    { cores: 4, members: 1000, threads: 1 },
    { cores: 128, members: 2000, threads: 8 },
  ])('all start at once, here $members with $threads threads each on $cores CPUs', async ({ cores, members, threads }) => {
    const { run, settle, started, waited } = open(new Machine(cores, plenty, 2500), { commandCpus: range(cores) });
    for (let member = 0; member < members; member += 1) void run(test(10_000, threads));
    await settle();
    expect([started.length, waited]).toEqual([members, []]);
  });

  it.each([
    { what: 'others keep all CPUs busy for hours', others: test(10_000_000, 128, 'python3 simulate.py') },
    { what: 'others in the background do', others: { ...test(10_000_000, 128, 'python3 simulate.py'), background: true } },
  ])('do not wait while $what, in the foreground or in the background', async ({ others }) => {
    const { run, pass, settle, started, waited } = open(new Machine(128, plenty, 2500), { commandCpus: range(124) });
    for (let index = 0; index < 20; index += 1) void run(others);
    await pass(30);
    for (const background of [false, true]) void run({ ...test(5, 8, `pnpm lint ${String(background)}`), background });
    await settle();
    expect([started.slice(20), waited]).toEqual([['pnpm lint false', 'pnpm lint true'], []]);
  });

  it('do not wait for searches that are known to take long', async () => {
    const { run, pass, settle, started, waited } = open(new Machine(4, plenty, 2500));
    const search = { command: 'grep -r TODO /', cpuS: 20, mb: 10, threads: 4, readOnly: true };
    void run(search);
    await pass(25);
    for (let index = 0; index < 20; index += 1) void run(search);
    await settle();
    expect([started.length, waited]).toEqual([21, []]);
  });

  it('finish as fast as the cores allow', async () => {
    const seconds = await open(new Machine(4, plenty, 2500)).swarm(400, () => [test(4)]);
    expect(seconds).toBeLessThan(400 * 1.05);
  });

  it('get an equal share of the CPUs, and so start fewer workers the more of them run', async () => {
    const { service, pass } = open(new Machine(128, plenty, 2500), { commandCpus: range(124) });
    const admitted = [];
    for (let index = 0; index < 60; index += 1) {
      admitted.push(await service.admit({ command: 'pnpm test', background: false, readOnly: false, fromUser: false, signal: new AbortController().signal, onWait: () => {} }));
    }
    const cpus = admitted.map((command) => command.cpus?.length ?? 124);
    expect([cpus[0], cpus[1], cpus[3], cpus[59]]).toEqual([124, 64, 32, 8]);
    expect(cpus).toEqual(cpus.toSorted((a, b) => b - a));
    for (const command of admitted) command.ended(0);
    await pass(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('commands that start one worker for each CPU that they see', () => {
  const build = (cpuS: number, rest: Partial<Work> = {}): Work => ({ command: 'cargo build', firstS: 1, cpuS, lastS: 1, threads: FOR_EACH_CPU, mb: 300, workerMb: 60, growS: 5, ...rest });
  const suite = (cpuS: number, rest: Partial<Work> = {}): Work => ({ command: 'cd /repo && pnpm test 2>&1 | tail -40', firstS: 1, cpuS, threads: FOR_EACH_CPU, mb: 200, workerMb: 80, workerS: 0.3, growS: 5, ...rest });
  const script = (member: number, cpuS: number): Work => ({ command: `python3 check_${String(member)}.py`, cpuS, mb: 80 });

  function openLarge(totalMb = 512_000) {
    const machine = new Machine(128, totalMb, 4000);
    return { machine, ...open(machine, { commandCpus: range(124) }) };
  }

  it('get the CPUs that single-threaded ones leave, however many of these run', async () => {
    const { run, pass, started, machine } = openLarge();
    for (let member = 0; member < 30; member += 1) void run(script(member, 60));
    await pass(3);
    void run(build(600));
    await pass(12);
    expect(started.at(-1)).toBe('cargo build');
    expect(machine.processes.size).toBe(30);
  });

  it.each([
    { what: 'one test run each', work: (member: number) => [suite(100 + (member * 37) % 200)] },
    { what: 'two builds each, with a pause', work: (member: number) => [build(100 + (member * 37) % 200, { afterS: member % 9 }), build(100 + (member * 53) % 200, { afterS: 5 + member % 9 })] },
    { what: 'an installation, a build and tests in one command', work: (member: number) => [{ command: 'pnpm install && pnpm build && pnpm test', waitS: 2 + member % 9, cpuS: 4, mb: 200, next: build(50 + (member * 37) % 150, { next: suite(50 + (member * 53) % 150) }) }] },
  ])('leave hardly any CPU idle until the last of 127 has ended: $what', async ({ work }) => {
    const { swarm, machine } = openLarge();
    const seconds = await swarm(127, work);
    expect(seconds).toBeLessThan((await idealSeconds(128, 127, work)) * 1.12);
    expect(machine.kills).toBe(0);
  });

  it.each([48, 64, 96, 192])('leave hardly any CPU idle on a machine with %d CPUs either', async (cores) => {
    const work = (member: number): Work[] => [build(100 + (member * 37) % 200, { afterS: member % 9 }), suite(60 + (member * 53) % 120, { afterS: 5 + member % 9 })];
    const machine = new Machine(cores, cores * 4096, 4000);
    const seconds = await open(machine, { commandCpus: range(cores - 2) }).swarm(127, work);
    expect(seconds).toBeLessThan((await idealSeconds(cores, 127, work)) * 1.12);
    expect(machine.kills).toBe(0);
  });

  it('are done about as soon as on an ideal machine while the CPUs are mostly idle', async () => {
    const work = (member: number): Work[] => range(16).map((step) => {
      const dice = (member * 31 + step * 17) % 16;
      const afterS = 7 + (member * 7 + step * 5) % 13;
      if (dice === 0) return build(30 + (member * 37) % 60, { afterS });
      if (dice < 5) return { ...script(member * 100 + step, 3 + (member + step) % 12), afterS };
      return { ...small(dice < 10 ? 'git status --short' : 'ls -la src && cat package.json'), afterS };
    });
    const buildsOf = (seconds: number[]) => (next: Work, tookS: number): void => {
      if (next.command === 'cargo build') seconds.push(tookS);
    };
    const took: number[] = [];
    const ideal: number[] = [];
    const seconds = await openLarge().swarm(127, work, buildsOf(took));
    expect(seconds).toBeLessThan((await idealSeconds(128, 127, work, buildsOf(ideal))) * 1.05);
    expect(median(took)).toBeLessThan(median(ideal) * 1.6);
  });

  it('take fewer CPUs where their workers would fill the memory, and all finish', async () => {
    const work = (member: number): Work[] => [suite(100 + (member * 37) % 200), build(100 + (member * 53) % 200)];
    const { swarm, machine } = openLarge(64_000);
    const seconds = await swarm(127, work);
    expect(machine.kills).toBe(0);
    expect(seconds).toBeLessThan((await idealSeconds(128, 127, work)) * 1.15);
  });

  it('take all CPUs alone, and fewer when even that is too much for the memory', async () => {
    const { run, pass, running } = openLarge(64_000);
    void run(build(2000));
    await pass(0);
    expect(running.get('cargo build')!.admitted.cpus).toEqual(range(124));
    const short = open(new Machine(128, 64_000, 57_000), { commandCpus: range(124) });
    void short.run(build(20));
    await short.pass(0);
    expect(short.running.get('cargo build')!.admitted.cpus).toEqual(range(16));
  });

  it('do not hold back others for the memory of workers that they will not start any more', async () => {
    const { run, pass, settle, swarm, running, waited } = openLarge(64_000);
    await swarm(1, () => [build(200)]);
    for (let index = 0; index < 20; index += 1) void run({ command: `wait-${String(index)}`, waitS: 1000, cpuS: 1, mb: 15 });
    for (let index = 0; index < 5; index += 1) void run(build(3000));
    await pass(10);
    expect(running.get('cargo build')!.admitted.cpus!.length).toBeLessThanOrEqual(16);
    for (let member = 0; member < 60; member += 1) void run(script(member, 30));
    await settle();
    expect(waited).toEqual([]);
  });
});

describe('a command that gets more CPUs while it runs', () => {
  const moves: { readonly pids: readonly number[]; readonly cpus: readonly number[] }[] = [];
  const spin = (command: string): Work => ({ command, cpuS: 10_000, threads: 8, mb: 100 });

  it('does so only when no other program uses them', async () => {
    const machine = new Machine(128, 10_000_000, 2500);
    machine.takenByOthers = 0.9;
    const { run, pass, running } = open(machine, { commandCpus: range(124) });
    const move = vi.spyOn(machine, 'moveProcesses');
    for (let index = 0; index < 12; index += 1) void run(spin(`make ${String(index)}`));
    await pass(20);
    expect(move).not.toHaveBeenCalled();
    machine.takenByOthers = 0;
    machine.end(running.get('make 0')!.pid, 0);
    await pass(20);
    expect(move).toHaveBeenCalled();
  });

  /** One that began beside many others, most of which end soon, while the rest keep this many CPUs busy. */
  async function openCrowded(busyCpus: number, last: Work, machine = new Machine(128, 10_000_000, 2500)) {
    const opened = open(machine, { commandCpus: range(124) });
    for (let index = 0; index < 60; index += 1) void opened.run({ ...spin(`make ${String(index)}`), cpuS: 5 });
    for (let index = 0; index < busyCpus; index += 1) void opened.run({ command: `python3 check_${String(index)}.py`, cpuS: 10_000, mb: 10 });
    void opened.run(last);
    await opened.pass(1);
    const cpusOf = (): readonly number[] => machine.processes.get(opened.running.get(last.command)!.pid)!.cpus!;
    return { machine, ...opened, cpusOf };
  }

  it('gets the idle ones beside its own', async () => {
    const { pass, cpusOf } = await openCrowded(60, spin('make last'));
    const before = cpusOf();
    expect(before).toHaveLength(8);
    await pass(20);
    expect(cpusOf()).toEqual(expect.arrayContaining([...before]));
    expect(cpusOf().length).toBeGreaterThan(8);
    expect(cpusOf().length).toBeLessThanOrEqual(8 + 124 - 60);
  });

  it('gets more again when still more of them are idle, and all of its processes follow', async () => {
    const { pass, cpusOf, machine, running } = await openCrowded(80, { ...spin('make last'), threads: 200 });
    await pass(20);
    const between = cpusOf().length;
    expect(between).toBeGreaterThan(8);
    for (let index = 0; index < 60; index += 1) machine.end(running.get(`python3 check_${String(index)}.py`)!.pid, 0);
    await pass(20);
    expect(cpusOf().length).toBeGreaterThan(between);
  });

  it('is not moved for a few CPUs more', async () => {
    const machine = new Machine(128, 10_000_000, 2500);
    const { run, pass } = open(machine, { commandCpus: range(124) });
    const move = vi.spyOn(machine, 'moveProcesses');
    for (let index = 0; index < 48; index += 1) void run({ command: `python3 check_${String(index)}.py`, cpuS: 10_000, mb: 10 });
    await pass(5);
    void run({ ...spin('make last'), threads: 60 });
    await pass(20);
    expect(move).not.toHaveBeenCalled();
  });

  it('stays where it is when its workers would take too much of the memory that is left', async () => {
    const { pass, cpusOf } = await openCrowded(20, spin('make last'), new Machine(128, 64_000, 40_000));
    await pass(20);
    expect(cpusOf()).toHaveLength(8);
  });

  it('leaves the memory free that the workers of its next tool will take', async () => {
    const machine = new Machine(128, 64_000, 4000);
    const { run, pass, kills } = open(machine, { commandCpus: range(124) });
    const build: Work = { command: 'cargo build', cpuS: 400, threads: FOR_EACH_CPU, mb: 300, workerMb: 150, growS: 5 };
    const large: Work = { command: 'python3 large.py', cpuS: 100, mb: 2500, growS: 20 };
    void run(build);
    void run(large);
    await pass(120);
    for (let index = 0; index < 60; index += 1) void run({ ...spin(`make ${String(index)}`), cpuS: 5 });
    for (let index = 0; index < 3; index += 1) void run({ command: 'make last && cargo build', cpuS: 200, threads: 8, mb: 100, next: { ...build, cpuS: 3000 } });
    await pass(12);
    for (let index = 0; index < 30; index += 1) void run(large);
    let mostBytes = 0;
    while (machine.processes.size > 0) {
      await pass(1);
      mostBytes = Math.max(mostBytes, machine.usedBytes);
    }
    expect(mostBytes).toBeGreaterThan(48_000 * MB);
    expect(mostBytes).toBeLessThan((64_000 - 6144) * MB);
    expect(kills).toEqual([]);
  });

  it('goes on where it is when its processes cannot be moved, and nobody tries again', async () => {
    const machine = new Machine(128, 10_000_000, 2500);
    let tries = 0;
    machine.moveProcesses = () => {
      tries += 1;
      return Promise.reject(new Error('Operation not permitted'));
    };
    const { pass, cpusOf } = await openCrowded(60, spin('make last'), machine);
    await pass(20);
    expect(tries).toBe(1);
    expect(cpusOf()).toHaveLength(8);
  });

  async function openWithTwo(processes: (leader: number, cpus: string) => readonly { readonly pid: number; readonly cpus: string }[]) {
    moves.length = 0;
    const machine = new Machine(128, 10_000_000, 2500);
    const opened = open(machine, { commandCpus: range(124) });
    for (let index = 0; index < 60; index += 1) void opened.run({ ...spin(`make ${String(index)}`), cpuS: 5 });
    const look = machine.look.bind(machine);
    vi.spyOn(machine, 'look').mockImplementation((leaders) => {
      const { uses, tookMs } = look(leaders);
      return { uses: new Map([...uses].map(([pid, use]) => [pid, { ...use, processes: processes(pid, use.processes[0]!.cpus) }])), tookMs };
    });
    vi.spyOn(machine, 'moveProcesses').mockImplementation((pids, cpus) => {
      moves.push({ pids, cpus });
      for (const pid of pids) machine.move(pid, cpus);
      return Promise.resolve();
    });
    void opened.run(spin('make last'));
    return { machine, ...opened };
  }

  it('takes along all of its processes that are still where it was, also those that start meanwhile, and each only once', async () => {
    let started = 0;
    const { pass, running } = await openWithTwo((leader, cpus) => [{ pid: leader, cpus }, { pid: 9000 + (started += 1), cpus: started > 3 ? '0-7' : cpus }, { pid: 1, cpus: '5' }]);
    await pass(30);
    const { pid } = running.get('make last')!;
    const moved = moves.flatMap(({ pids }) => pids);
    expect(moved).toContain(pid);
    expect(moved).not.toContain(1);
    expect(new Set(moved).size).toBe(moved.length);
    expect(moves.at(-1)!.cpus.length).toBeGreaterThan(8);
  });
});

describe('a command that has to wait', () => {
  const full = (): Machine => new Machine(4, 4096, 3500);

  it('starts in its turn, and one always runs', async () => {
    const { run, pass, settle, started, waited, running } = open(full());
    for (const name of ['one', 'two', 'three']) void run({ command: name, cpuS: 2, mb: 300 });
    await settle();
    expect([started, waited]).toEqual([['one'], ['two', 'three']]);
    await pass(3);
    expect([started, running.size]).toEqual([['one', 'two'], 1]);
    await pass(3);
    expect(started).toEqual(['one', 'two', 'three']);
  });

  it('is overtaken only by small ones, and they do not delay it', async () => {
    const machine = new Machine(4, 16_000, 2500);
    const { run, pass, settle, swarm, started, waited, running } = open(machine);
    const build: Work = { command: 'pnpm build', cpuS: 8, mb: 9800, growS: 1 };
    const lint: Work = { command: 'pnpm lint', cpuS: 1, mb: 1000 };
    await swarm(1, () => [build, lint]);
    void run({ ...lint, neverEnds: true });
    void run(build);
    await pass(2);
    const first = running.get('pnpm build');
    void run(build);
    void run(lint);
    for (let index = 0; index < 60; index += 1) void run({ command: 'mkdir out', cpuS: 0.05, mb: 30, neverEnds: true });
    await settle();
    // Together, the small ones take at most a quarter of the 2,400 MB that stay free.
    expect(started.slice(4)).toEqual(Array.from({ length: 18 }, () => 'mkdir out'));
    expect(waited.slice(0, 2)).toEqual(['pnpm build', 'pnpm lint']);
    machine.end(first!.pid, 0);
    await pass(0);
    expect(started.slice(22)).toEqual(['pnpm build']);
  });

  it('is not overtaken by one in the background that would take the memory it waits for', async () => {
    const { run, pass, swarm, started } = open(new Machine(4, 16_000, 2500));
    const lint: Work = { command: 'pnpm lint', cpuS: 1, mb: 1000 };
    await swarm(1, () => [{ command: 'pnpm build', cpuS: 1, mb: 7000 }, lint]);
    void run({ command: 'pnpm build', cpuS: 8, mb: 7000 });
    await pass(2);
    void run({ command: 'pnpm build', cpuS: 1, mb: 7000 });
    void run({ ...lint, background: true });
    await pass(3);
    expect(started.slice(3)).toEqual([]);
    await pass(10);
    expect(started.slice(3)).toEqual(['pnpm build', 'pnpm lint']);
  });

  it('is overtaken by a kind of command that has always ended soon, by more of them the longer it does', async () => {
    const { run, pass, swarm, started, waited } = open(new Machine(4, 16_000, 2500));
    await swarm(1, () => [{ command: 'pnpm build', cpuS: 2, mb: 9000 }, small(), small(), small()]);
    void run({ command: 'pnpm build', cpuS: 1000, mb: 9000 });
    await pass(1);
    void run({ command: 'pnpm build', cpuS: 1, mb: 9000 });
    void swarm(127, () => [small()]);
    await pass(2);
    expect(started.filter((command) => command === 'git add a.ts')).toHaveLength(130);
    expect(new Set(waited)).toContain('pnpm build');
  });

  it('says so only when it is for more than a moment', async () => {
    const { run, pass, started, waited } = open(full());
    for (const [command, cpuS] of [['one', 0.1], ['two', 0.5], ['three', 0.1]] as const) void run({ command, cpuS, mb: 300 });
    await pass(1);
    expect([started, waited]).toEqual([['one', 'two', 'three'], ['three']]);
  });

  it('leaves the line as soon as it is stopped, and the next one moves up', async () => {
    const { run, pass, started } = open(full());
    const stop = new AbortController();
    void run({ command: 'one', cpuS: 2, mb: 300 });
    const stopped = run({ command: 'two', cpuS: 2, mb: 300 }, { signal: stop.signal });
    void run({ command: 'three', cpuS: 2, mb: 300 });
    await pass(0);
    stop.abort(userCancellationReason());
    await expect(stopped).rejects.toBe(stop.signal.reason);
    await pass(3);
    expect(started).toEqual(['one', 'three']);
    await expect(run(small(), { signal: stop.signal })).rejects.toBe(stop.signal.reason);
  });

  it('does not wait for a dev server in the background', async () => {
    const { run, pass, started } = open(full());
    void run({ command: 'pnpm dev', cpuS: 1, mb: 400, background: true, neverEnds: true });
    await pass(2);
    void run({ command: 'pnpm test', cpuS: 1, mb: 100 });
    await pass(0);
    expect(started).toEqual(['pnpm dev', 'pnpm test']);
  });

  it('waits for builds in the background, but not for idle ones when it runs in the background too', async () => {
    const { run, pass, started } = open(full());
    void run({ command: 'pnpm dev', cpuS: 5, mb: 400, background: true, neverEnds: true });
    void run({ command: 'pnpm watch', cpuS: 1, mb: 100, background: true, neverEnds: true });
    await pass(4);
    expect(started).toEqual(['pnpm dev']);
    await pass(3);
    expect(started).toEqual(['pnpm dev', 'pnpm watch']);
  });

  it('starts after five minutes at the front, whatever the others do', async () => {
    const { run, pass, started } = open(full());
    void run({ command: 'one', cpuS: 10_000, mb: 300 });
    void run({ command: 'two', cpuS: 10_000, mb: 300 });
    void run({ command: 'three', cpuS: 1, mb: 10 });
    await pass(299);
    expect(started).toEqual(['one']);
    await pass(2);
    expect(started).toEqual(['one', 'two']);
    await pass(300);
    expect(started).toEqual(['one', 'two', 'three']);
  });

  it('does not wait because of what another program in an earlier command took', async () => {
    const { run, pass, settle, started } = open(new Machine(4, 16_000, 2500));
    void run({ command: 'cd /repo && pnpm build 2>&1 | tail -5', cpuS: 2, mb: 9000 });
    await pass(3);
    void run({ command: 'pnpm build', cpuS: 100, mb: 9000 });
    await pass(1);
    for (const command of ['cd /repo && mkdir out', 'echo done | tail -1']) void run(small(command));
    await settle();
    expect(started.slice(2)).toEqual(['cd /repo && mkdir out', 'echo done | tail -1']);
  });

  it('starts when a command moves to the background, and leaves no timer behind', async () => {
    const machine = full();
    const { run, pass, started, running } = open(machine);
    void run({ command: 'one', cpuS: 10_000, mb: 300 });
    void run({ command: 'two', cpuS: 1, mb: 10 });
    await pass(1);
    running.get('one')!.admitted.movedToBackground();
    await pass(0);
    expect(started).toEqual(['one', 'two']);
    await pass(2);
    machine.end(running.get('one')!.pid, 0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('no command waits', () => {
  const heavy: Work = { command: 'pnpm build', cpuS: 100, mb: 300 };

  it.each([
    { why: 'when it only reads files', work: { ...small('cat a.ts'), readOnly: true }, request: {} },
    { why: 'when the user typed it', work: small(), request: { fromUser: true } },
  ])('$why', async ({ work, request }) => {
    const { run, settle, started, waited } = open(new Machine(4, 4096, 3500));
    void run(heavy);
    void run({ ...heavy, command: 'pnpm lint' });
    void run(work, request);
    await settle();
    expect([started, waited]).toEqual([['pnpm build', work.command], ['pnpm lint']]);
  });

  it.each([
    { why: 'the setting is 0', task: { commandMinAvailableMemoryMb: 0 }, measurable: true },
    { why: 'memory cannot be measured', task: { commandMinAvailableMemoryMb: 600 }, measurable: false },
  ])('when $why, and a kill is still explained', async ({ task, measurable }) => {
    const machine = new Machine(4, 4096, 3500);
    const { run, pass, waited, kills } = open(machine, { task, measurable });
    for (const command of ['one', 'two', 'three']) void run({ command, cpuS: 100, mb: 300 });
    await pass(2);
    expect(waited).toEqual([]);
    expect(kills).toHaveLength(2);
  });

  const PLENTY_FOR_EACH_MB = 4096;
  const builds = (member: number): Work => ({ command: 'cargo build', firstS: 1, cpuS: 50 + (member * 37) % 100, lastS: 1, threads: FOR_EACH_CPU, mb: 300, workerMb: 60, growS: 5 });

  it.each<{ readonly what: string; readonly members: number; readonly work: (member: number) => readonly Work[] }>([
    { what: '127 subagents that run small commands, scripts and large tests', members: 127, work: (member) => [small(), small(`python3 check-${String(member)}.py`), suite(1500)] },
    { what: '127 subagents that all start the same new build', members: 127, work: (member) => [builds(member), { ...builds(member), afterS: member % 9 }] },
    { what: '127 subagents whose new installation waits for long before a build', members: 127, work: (member) => [{ command: 'npm ci', waitS: 20 + member % 15, cpuS: 6, mb: 400, growS: 4 }, builds(member)] },
    { what: '1,000 subagents that all start the same new build', members: 1000, work: (member) => [builds(member)] },
    { what: '1,000 subagents with a new test each, in the background', members: 1000, work: (member) => [{ command: `pytest test_${String(member)}.py`, cpuS: 20, mb: 350, growS: 8, background: true }] },
  ])('while there is plenty of memory, here for $what', async ({ members, work }) => {
    const { swarm, waited } = open(new Machine(128, members * PLENTY_FOR_EACH_MB, 6000), { commandCpus: range(124) });
    await swarm(members, work);
    expect(waited).toEqual([]);
  });

  it('for long once the running ones of its kind stay small, though none of them has ended', async () => {
    const { run, pass, started } = open(new Machine(4, 16_000, 2500));
    for (let member = 0; member < 127; member += 1) void run({ command: 'python3 wait.py', cpuS: 0.01, mb: 1, neverEnds: true });
    await pass(1);
    expect(started.length).toBeLessThan(10);
    await pass(239);
    expect(started).toHaveLength(127);
  });

  it('that fits into what the user wants to keep free', async () => {
    const machine = new Machine(4, 4096, 3000);
    const task = { commandMinAvailableMemoryMb: 900 };
    const { run, pass, started } = open(machine, { task });
    void run({ command: 'one', cpuS: 100, mb: 200 });
    void run({ command: 'two', cpuS: 100, mb: 200 });
    await pass(1);
    expect(started).toEqual(['one']);
    task.commandMinAvailableMemoryMb = 200;
    await pass(1);
    expect(started).toEqual(['one', 'two']);
  });
});

it.each([
  { what: 'all of it', task: {}, cpus: 128, kept: 0, waitFor: 'nothing' },
  { what: 'less when the user wants memory to stay free', task: { commandMinAvailableMemoryMb: 6144 }, cpus: 124, kept: 6144, waitFor: 'memory' },
])('logs once how much of the machine commands get: $what', async ({ task, cpus, kept, waitFor }) => {
  const info = vi.fn();
  const { run, pass } = open(new Machine(128, 512_000, 4000), { task, commandCpus: range(124), log: { ...stubLog(), info } });
  expect(info).not.toHaveBeenCalled();
  void run(small());
  void run(small());
  await pass(1);
  expect(info.mock.calls).toEqual([['commands of agents get what this machine has', { cpus: 128, cpusForCommands: cpus, memoryMb: [512_000], memoryKeptFreeMb: kept, waitFor }]]);
});

it('logs why commands wait, at most every ten seconds', async () => {
  const info = vi.fn();
  const { run, pass } = open(new Machine(4, 4096, 3000), { commandCpus: range(4), log: { ...stubLog(), info } });
  for (const command of ['one', 'two', 'three']) void run({ command, cpuS: 9, mb: 200 });
  await pass(25);
  const waits = info.mock.calls.filter(([message]) => message === 'commands wait for running ones').map(([, fields]) => fields as Record<string, unknown>);
  expect(waits[0]).toEqual({ running: 1, waiting: 2, cpus: 4, idleCpus: 0, availableMb: [896], expectedGrowthMb: 256 });
  expect(waits.length).toBeLessThanOrEqual(3);
});

it('goes on when it cannot look at the running commands, and when they all end while it looks', async () => {
  const machine = new Machine(4, 4096, 3500);
  const { run, pass, started, running } = open(machine);
  const look = vi.spyOn(machine, 'look').mockImplementationOnce(() => {
    throw new Error('EMFILE: too many open files');
  });
  void run({ command: 'one', cpuS: 1, mb: 300 });
  void run({ command: 'two', cpuS: 100, mb: 300 });
  await pass(2);
  expect(started).toEqual(['one', 'two']);

  look.mockClear();
  look.mockImplementationOnce((leaders) => {
    machine.end(running.get('two')!.pid, 0);
    void run({ command: 'three', cpuS: 100, mb: 300 });
    return { uses: new Map([...leaders].map((pid) => [pid, { bytes: 1, cpuMs: 1, runnable: 9, working: true, processes: [] }])), tookMs: 1 };
  });
  await pass(12);
  expect(look).toHaveBeenCalled();
  expect(started).toEqual(['one', 'two', 'three']);
});

it('spends little time on looking at the running commands, however many processes the machine has', async () => {
  const machine = new Machine(4, 4096, 3500);
  machine.lookMs = 100;
  const clock = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => clock() + machine.spentLookingMs);
  const { run, pass, waited } = open(machine);
  for (const command of ['one', 'two']) void run({ command, cpuS: 10_000, mb: 300 });
  await pass(60);
  expect(waited).toEqual(['two']);
  expect(machine.spentLookingMs / performance.now()).toBeLessThan(0.055);
});

it('tells that a command was killed alone, and does not blame memory when somebody stopped the command or nothing was killed', async () => {
  const machine = new Machine(4, 4096, 3500);
  const { run, pass, kills, service } = open(machine);
  void run({ command: 'pnpm build', cpuS: 10, mb: 900, growS: 5 });
  await pass(10);
  expect(kills).toEqual([{ command: 'pnpm build', usedBytes: expect.any(Number) as number, alone: true }]);
  const request = { command: 'make', background: false, readOnly: false, fromUser: false, signal: new AbortController().signal, onWait: () => {} };
  const unrelated = await service.admit(request);
  expect(unrelated.ended(137)).toBeUndefined();
  const stopped = await service.admit(request);
  machine.kills += 1;
  expect(stopped.ended(null)).toBeUndefined();
});
