import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { userCancellationReason } from '#/_base/utils/abort';
import { BashParserService } from '#/app/bashParser/bashParserService';
import type { AdmittedCommand, CommandRequest, OutOfMemoryKill } from '#/app/commandAdmission/commandAdmission';
import { CommandAdmissionService } from '#/app/commandAdmission/commandAdmissionService';
import type { SessionUses } from '#/app/commandAdmission/sessionUse';
import type { IConfigService } from '#/app/config/config';
import type { IHostProcessService } from '#/os/interface/hostProcess';

import { stubLog } from '../../_base/log/stubs';

const MB = 1024 ** 2;
const TICK_MS = 50;
const parser = new BashParserService();

interface Work {
  readonly command: string;
  readonly cpuS: number;
  readonly mb: number;
  /** The CPU time after which the command has all of its memory. */
  readonly growS?: number;
  readonly threads?: number;
  readonly background?: boolean;
  readonly neverEnds?: boolean;
  readonly readOnly?: boolean;
}

interface Process {
  readonly work: Work;
  readonly end: (exitCode: number) => void;
  cpuS: number;
  bytes: number;
}

/** A machine that shares its cores between commands and, like the kernel, kills the largest one when memory runs out. */
class Machine {
  readonly processes = new Map<number, Process>();
  kills = 0;
  lookMs = 0;
  spentLookingMs = 0;
  mostAtOnce = 0;
  /** How long this process waited for a CPU. A thread of a command has a hundredth of its weight. */
  waitedMs = 0;
  /** Some CPUs stay free of commands for this process. */
  keepsFree = false;
  /** For which share of the time it waits while commands keep all CPUs busy, whatever their weight. */
  waitsForCommands = 0;
  /** For which share of the time it waits because of each command, however little that needs, because all of them wake up again and again. */
  waitsForEach = 0;
  /** How many CPUs this process uses itself. */
  ownCpus = 0;
  /** The share of all CPUs that other programs take, which do not give way. */
  takenByOthers = 0;
  /** This process has nothing to do in every other period of this length. */
  pauseMs = 0;
  private pids = 100;

  constructor(readonly cores: number, readonly totalMb: number, public otherMb: number) {}

  get usedBytes(): number {
    return [...this.processes.values()].reduce((sum, { bytes }) => sum + bytes, this.otherMb * MB);
  }

  run(work: Work, end: Process['end']): number {
    this.pids += 1;
    this.processes.set(this.pids, { work, end, cpuS: 0, bytes: 0 });
    this.mostAtOnce = Math.max(this.mostAtOnce, this.processes.size);
    return this.pids;
  }

  tick(): void {
    const busy = [...this.processes.values()].filter(({ work, cpuS }) => cpuS < work.cpuS);
    const threads = busy.reduce((sum, { work }) => sum + (work.threads ?? 1), 0);
    const load = this.keepsFree ? 0 : threads / this.cores / 100;
    const pauses = this.pauseMs > 0 && Math.floor(performance.now() / this.pauseMs) % 2 === 1;
    if (!pauses) this.waitedMs += TICK_MS * Math.max(this.takenByOthers, threads < this.cores ? 0 : this.waitsForCommands, load / (1 + load), Math.min(0.9, busy.length * this.waitsForEach));
    const left = (this.cores - this.ownCpus) * (1 - this.takenByOthers);
    for (const process of busy) process.cpuS += (process.work.threads ?? 1) * Math.min(1, left / threads) * (TICK_MS / 1000);
    for (const process of this.processes.values()) process.bytes = process.work.mb * MB * Math.min(1, process.cpuS / (process.work.growS ?? 0.1));
    while (this.usedBytes > this.totalMb * MB && this.processes.size > 0) {
      const [pid] = [...this.processes].toSorted(([, a], [, b]) => b.bytes - a.bytes)[0]!;
      this.kills += 1;
      this.end(pid, 137);
    }
    for (const [pid, { work, cpuS }] of this.processes) if (cpuS >= work.cpuS && work.neverEnds !== true) this.end(pid, 0);
  }

  look(leaders: ReadonlySet<number>): SessionUses {
    this.spentLookingMs += this.lookMs;
    const uses = [...this.processes].filter(([pid]) => leaders.has(pid)).map(([pid, { work, bytes, cpuS }]) => {
      const working = cpuS < work.cpuS;
      return [pid, { bytes, cpuMs: cpuS * 1000, runnable: working ? work.threads ?? 1 : 0, working }] as const;
    });
    return { uses: new Map(uses), tookMs: this.lookMs };
  }

  end(pid: number, exitCode: number): void {
    const process = this.processes.get(pid)!;
    this.processes.delete(pid);
    process.end(exitCode);
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function open(machine: Machine, { task = {}, measurable = true, commandCpus }: { task?: { commandMinAvailableMemoryMb?: number }; measurable?: boolean; commandCpus?: readonly number[] } = {}) {
  const config = { get: (section: string) => (section === 'task' ? task : undefined) } as unknown as IConfigService;
  const service = new CommandAdmissionService(config, parser, stubLog(), { agentCommandCpus: commandCpus } as IHostProcessService, {
    readMemory: () => (measurable ? [{ availableBytes: machine.totalMb * MB - machine.usedBytes, totalBytes: machine.totalMb * MB }] : []),
    readOutOfMemoryKills: () => machine.kills,
    measureSessions: async (leaders) => machine.look(leaders),
    parallelism: machine.cores,
    readCpuWaitMs: () => (measurable ? machine.waitedMs : undefined),
  });
  const started: string[] = [];
  const waited: string[] = [];
  const kills: (OutOfMemoryKill & { readonly command: string })[] = [];
  const running = new Map<string, { readonly pid: number; readonly admitted: AdmittedCommand }>();
  const startedAt = performance.now();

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
      });
      running.set(command, { pid, admitted });
      admitted.started(pid);
    });
  };
  /** Long enough for a command to tell that it waits, and too short for a look at the running ones. */
  const settle = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(250);
  };
  const pass = async (seconds: number): Promise<void> => {
    await vi.advanceTimersByTimeAsync(0);
    for (let ms = 0; ms < seconds * 1000; ms += TICK_MS) {
      machine.tick();
      await vi.advanceTimersByTimeAsync(TICK_MS);
    }
  };
  /** Lets each member run its commands one after another, and returns the seconds until all have ended. */
  const swarm = async (members: number, work: (member: number) => readonly Work[]): Promise<number> => {
    let left = members;
    for (let member = 0; member < members; member += 1) {
      void (async () => {
        for (const next of work(member)) await run(next);
        left -= 1;
      })();
    }
    while (left > 0) await pass(1);
    return (performance.now() - startedAt) / 1000;
  };
  return { service, run, pass, settle, swarm, started, waited, kills, running };
}

const range = (count: number): number[] => Array.from({ length: count }, (_, index) => index);
const compile = (member: number): Work => ({ command: `perl tools/compile.pl m${String(member)} 4 300`, cpuS: 4, mb: 308 });
const suite = (mb: number, command = 'cd /repo && pnpm test 2>&1 | tail -40'): Work => ({ command, cpuS: 20, mb, growS: 10 });
const small = (command = 'git add a.ts'): Work => ({ command, cpuS: 0.05, mb: 10 });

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

  it('do not take it from this process, and finish as fast as the cores allow', async () => {
    const machine = new Machine(4, plenty, 2500);
    const seconds = await open(machine).swarm(400, () => [test(4)]);
    expect(machine.waitedMs / (seconds * 1000)).toBeLessThan(0.05);
    expect(machine.mostAtOnce).toBeLessThanOrEqual(8);
    expect(seconds).toBeLessThan(400 * 1.05);
  });

  it.each([
    { cores: 64, members: 127 },
    { cores: 64, members: 270 },
    { cores: 128, members: 270 },
  ])('wait while this process does not get enough of it because of them, also with $cores cores and $members members', async ({ cores, members }) => {
    const machine = new Machine(cores, plenty, 2500);
    machine.waitsForCommands = 0.9;
    const { run, pass, started } = open(machine);
    for (let member = 0; member < members; member += 1) void run(test(10_000));
    await pass(20);
    expect(started).toHaveLength(cores);
  });

  it.each([0, 1.5, 2.2])('wait for each other also when each needs little, but hundreds of them keep this process waiting, which uses %d of 4 CPUs itself', async (ownCpus) => {
    const machine = new Machine(4, plenty, 2500);
    machine.waitsForEach = 0.0003;
    machine.ownCpus = ownCpus;
    const seconds = await open(machine).swarm(1000, () => [{ command: 'python3 report.py', cpuS: 0.6, mb: 6, threads: 0.0067 }]);
    expect(machine.mostAtOnce).toBeLessThan(450);
    expect(seconds).toBeLessThan(700);
  });

  it('take turns on a large machine, instead of slowing each other down with eight threads for each CPU', async () => {
    const machine = new Machine(128, plenty, 2500);
    const { swarm, running } = open(machine, { commandCpus: range(128) });
    let mostThreads = 0;
    const seconds = await swarm(127, () => [test(1, 8), test(80, 8), test(80, 8)].map((work) => ({ ...work, get cpuS() {
      mostThreads = Math.max(mostThreads, running.size * 8);
      return work.cpuS;
    } })));
    expect(seconds).toBeLessThan(((127 * 161) / 128) * 1.05);
    expect(mostThreads).toBeLessThanOrEqual(2 * 128 + 8);
  });

  it('do not wait for searches unless these are known to take long', async () => {
    const { run, pass, settle, started, waited } = open(new Machine(4, plenty, 2500));
    const search = { command: 'grep -r TODO /', cpuS: 20, mb: 10, threads: 4, readOnly: true };
    for (let index = 0; index < 4; index += 1) void run(search);
    void run({ ...small('git log'), readOnly: true });
    await settle();
    expect(started).toHaveLength(5);
    await pass(25);
    for (let index = 0; index < 4; index += 1) void run(search);
    void run({ ...small('git log'), readOnly: true });
    await settle();
    expect([started.slice(5), waited]).toEqual([['grep -r TODO /', 'grep -r TODO /', 'git log'], ['grep -r TODO /', 'grep -r TODO /']]);
  });

  it('get fewer CPUs when others wait, even if only one runs at a time', async () => {
    const { run, pass, running, started } = open(new Machine(128, 64_000, 57_000), { commandCpus: range(124) });
    for (let index = 0; index < 40; index += 1) void run({ command: `make ${String(index)}`, cpuS: 10, mb: 5000 });
    await pass(0);
    expect([started, running.get('make 0')!.admitted.cpus]).toEqual([['make 0'], undefined]);
    await pass(11);
    expect([started, running.get('make 1')!.admitted.cpus]).toEqual([['make 0', 'make 1'], range(8)]);
  });

  it('get fewer CPUs the more of them run, so that they start fewer workers', async () => {
    const { service, pass } = open(new Machine(128, plenty, 2500), { commandCpus: range(124) });
    const admitted = [];
    for (let index = 0; index < 60; index += 1) {
      admitted.push(await service.admit({ command: 'pnpm test', background: false, readOnly: false, fromUser: false, signal: new AbortController().signal, onWait: () => {} }));
    }
    const cpus = admitted.map((command) => command.cpus?.length ?? 124);
    expect([cpus[0], cpus[1], cpus[3], cpus[59]]).toEqual([124, 124, 64, 8]);
    expect(cpus).toEqual(cpus.toSorted((a, b) => b - a));
    for (const command of admitted) command.ended(0);
    await pass(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('count only for the CPUs that they get, though their kind took more before and they start more workers', async () => {
    const machine = new Machine(128, plenty, 2500);
    machine.keepsFree = true;
    const { run, pass, swarm } = open(machine, { commandCpus: range(124) });
    await swarm(1, () => [test(1000, 128)]);
    for (let index = 0; index < 20; index += 1) void run(test(1, 1, `pnpm lint ${String(index)}`));
    for (let index = 0; index < 100; index += 1) void run({ ...test(10_000, 128), command: 'pnpm test' });
    await pass(15);
    expect(machine.processes.size).toBeGreaterThan(20);
    expect(machine.processes.size).toBeLessThan(40);
    await pass(45);
    expect(machine.processes.size).toBeGreaterThan(40);
  });

  it.each([
    { cores: 128, hogs: 2, threads: 128 },
    { cores: 4, hogs: 8, threads: 1 },
  ])('do not wait for the end of $hogs others that keep all $cores CPUs busy for hours', async ({ cores, hogs, threads }) => {
    const machine = new Machine(cores, plenty, 2500);
    const { run, pass, started } = open(machine, { commandCpus: range(cores) });
    for (let index = 0; index < hogs; index += 1) void run(test(10_000_000, threads, 'python3 simulate.py'));
    await pass(5);
    for (let index = 0; index < 20; index += 1) void run(test(5, Math.min(8, cores)));
    await pass(40);
    expect(started).toContain('pnpm test');
    await pass(200);
    expect(started).toHaveLength(hogs + 20);
    expect(machine.processes.size).toBe(hogs);
  });

  it('do not add up while this process has nothing to do for a moment', async () => {
    const machine = new Machine(4, plenty, 2500);
    machine.pauseMs = 1000;
    await open(machine).swarm(400, () => [test(10)]);
    expect(machine.mostAtOnce).toBeLessThanOrEqual(8);
  });

  it('still run side by side when something else takes the CPU', async () => {
    const machine = new Machine(4, plenty, 2500);
    machine.takenByOthers = 0.9;
    const { run, pass, started } = open(machine);
    for (let index = 0; index < 20; index += 1) void run(test(2));
    await pass(5);
    expect(started).toHaveLength(4);
    await pass(20);
    expect([started.length, machine.processes.size]).toEqual([8, 4]);
  });

  it('all start within seconds while they only wait for something', async () => {
    const { run, pass, started } = open(new Machine(4, plenty, 2500));
    for (let index = 0; index < 1000; index += 1) void run({ command: 'python3 wait.py', cpuS: 0.01, mb: 1, neverEnds: true });
    await pass(15);
    expect(started).toHaveLength(1000);
  });

  it('do not hold back others from the background, and wait there for each other', async () => {
    const { run, pass, started } = open(new Machine(4, plenty, 2500));
    for (let index = 0; index < 20; index += 1) void run({ ...test(10_000), background: true });
    await pass(5);
    expect(started.length).toBeGreaterThanOrEqual(4);
    expect(started.length).toBeLessThanOrEqual(8);
    for (let index = 0; index < 3; index += 1) void run(test(10, 1, 'pnpm lint'));
    await pass(0);
    expect(started.slice(-3)).toEqual(['pnpm lint', 'pnpm lint', 'pnpm lint']);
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
    { why: 'memory cannot be measured', task: {}, measurable: false },
  ])('when $why, and a kill is still explained', async ({ task, measurable }) => {
    const machine = new Machine(4, 4096, 3500);
    const { run, pass, waited, kills } = open(machine, { task, measurable });
    for (const command of ['one', 'two', 'three']) void run({ command, cpuS: 100, mb: 300 });
    await pass(2);
    expect(waited).toEqual([]);
    expect(kills).toHaveLength(2);
  });

  it('while there is plenty of memory', async () => {
    const { swarm, waited } = open(new Machine(128, 524_288, 4000), { commandCpus: range(128) });
    await swarm(127, (member) => [small(), small(`python3 check-${String(member)}.py`), suite(1500)]);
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
    return { uses: new Map([...leaders].map((pid) => [pid, { bytes: 1, cpuMs: 1, runnable: 9, working: true }])), tookMs: 1 };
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
