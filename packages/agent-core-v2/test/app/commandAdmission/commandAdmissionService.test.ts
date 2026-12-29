import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { userCancellationReason } from '#/_base/utils/abort';
import { BashParserService } from '#/app/bashParser/bashParserService';
import type { AdmittedCommand, CommandRequest, OutOfMemoryKill } from '#/app/commandAdmission/commandAdmission';
import { CommandAdmissionService } from '#/app/commandAdmission/commandAdmissionService';
import type { SessionUse } from '#/app/commandAdmission/sessionUse';
import type { IConfigService } from '#/app/config/config';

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
  /** How long this process waited for a CPU. A command has a hundredth of its weight. */
  waitedMs = 0;
  waitingForOthers = 0;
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
    const load = busy.length / this.cores / 100;
    const pauses = this.pauseMs > 0 && Math.floor(performance.now() / this.pauseMs) % 2 === 1;
    if (!pauses) this.waitedMs += TICK_MS * Math.max(this.waitingForOthers, load / (1 + load));
    for (const process of busy) process.cpuS += Math.min(1, this.cores / busy.length) * (TICK_MS / 1000);
    for (const process of this.processes.values()) process.bytes = process.work.mb * MB * Math.min(1, process.cpuS / (process.work.growS ?? 0.1));
    while (this.usedBytes > this.totalMb * MB && this.processes.size > 0) {
      const [pid] = [...this.processes].toSorted(([, a], [, b]) => b.bytes - a.bytes)[0]!;
      this.kills += 1;
      this.end(pid, 137);
    }
    for (const [pid, { work, cpuS }] of this.processes) if (cpuS >= work.cpuS && work.neverEnds !== true) this.end(pid, 0);
  }

  look(leaders: ReadonlySet<number>): Map<number, SessionUse> {
    this.spentLookingMs += this.lookMs;
    return new Map([...this.processes].filter(([pid]) => leaders.has(pid)).map(([pid, { work, bytes, cpuS }]) => [pid, { bytes, cpuMs: cpuS * 1000, working: cpuS < work.cpuS }]));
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

function open(machine: Machine, task: { commandMinAvailableMemoryMb?: number } = {}, measurable = true) {
  const service = new CommandAdmissionService({ get: (section: string) => (section === 'task' ? task : undefined) } as unknown as IConfigService, parser, stubLog(), {
    readMemory: () => (measurable ? [{ availableBytes: machine.totalMb * MB - machine.usedBytes, totalBytes: machine.totalMb * MB }] : []),
    readOutOfMemoryKills: () => machine.kills,
    measureSessions: (leaders) => machine.look(leaders),
    cores: machine.cores,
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
  return { service, run, pass, swarm, started, waited, kills, running };
}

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

  it('leave room for one that already takes more than others of its kind did, because it is likely to go on growing', async () => {
    const { run, pass, waited } = open(new Machine(4, 16_000, 2500));
    void run(small('pnpm test'));
    void run({ command: 'pnpm build', cpuS: 1, mb: 7000 });
    await pass(3);
    void run({ command: 'pnpm test', cpuS: 20, mb: 5000, growS: 10 });
    await pass(5);
    void run({ command: 'pnpm build', cpuS: 1, mb: 7000 });
    await pass(0);
    expect(waited).toEqual(['pnpm build']);
  });

  it('start fewer at once after the system killed one of them, and more again after each one that ends', async () => {
    const machine = new Machine(4, 16_000, 2500);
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

  it('do not take it from this process, and finish as fast as the cores allow', async () => {
    const machine = new Machine(4, plenty, 2500);
    const seconds = await open(machine).swarm(400, () => [{ command: 'pnpm test', cpuS: 4, mb: 100 }]);
    expect(machine.waitedMs / (seconds * 1000)).toBeLessThan(0.12);
    expect(machine.mostAtOnce).toBeLessThan(60);
    expect(seconds).toBeLessThan(400 * 1.05);
  });

  it('do not add up while this process has nothing to do for a moment', async () => {
    const machine = new Machine(4, plenty, 2500);
    machine.pauseMs = 1000;
    await open(machine).swarm(400, () => [{ command: 'pnpm test', cpuS: 10, mb: 100 }]);
    expect(machine.mostAtOnce).toBeLessThan(130);
  });

  it('still run side by side when something else takes the CPU', async () => {
    const machine = new Machine(4, plenty, 2500);
    machine.waitingForOthers = 0.9;
    const { run, pass, started } = open(machine);
    for (let index = 0; index < 20; index += 1) void run({ command: 'pnpm test', cpuS: 100, mb: 100 });
    await pass(5);
    expect(started).toHaveLength(8);
  });

  it('all start within seconds while they only wait for something', async () => {
    const { run, pass, started } = open(new Machine(4, plenty, 2500));
    for (let index = 0; index < 1000; index += 1) void run({ command: 'sleep 600', cpuS: 0.01, mb: 1, neverEnds: true });
    await pass(15);
    expect(started).toHaveLength(1000);
  });
});

describe('a command that has to wait', () => {
  const full = (): Machine => new Machine(4, 4096, 3500);

  it('starts in its turn, and one always runs', async () => {
    const { run, pass, started, waited, running } = open(full());
    for (const name of ['one', 'two', 'three']) void run({ command: name, cpuS: 2, mb: 300 });
    await pass(0);
    expect([started, waited]).toEqual([['one'], ['two', 'three']]);
    await pass(3);
    expect([started, running.size]).toEqual([['one', 'two'], 1]);
    await pass(3);
    expect(started).toEqual(['one', 'two', 'three']);
  });

  it('is not overtaken by a later one that needs less', async () => {
    const { run, pass, started, waited } = open(new Machine(4, 16_000, 2500));
    const build: Work = { command: 'pnpm build', cpuS: 2, mb: 7000, growS: 1 };
    void run(build);
    void run(small());
    await pass(3);
    void run(build);
    void run(build);
    void run(small());
    await pass(1);
    expect([started.slice(2), waited]).toEqual([['pnpm build'], ['pnpm build', 'git add a.ts']]);
    await pass(2);
    expect(started.slice(2)).toEqual(['pnpm build', 'pnpm build', 'git add a.ts']);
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
    const { run, pass, started, waited } = open(new Machine(4, 4096, 3500));
    void run(heavy);
    void run({ ...heavy, command: 'pnpm lint' });
    void run(work, request);
    await pass(0);
    expect([started, waited]).toEqual([['pnpm build', work.command], ['pnpm lint']]);
  });

  it.each([
    { why: 'the setting is 0', task: { commandMinAvailableMemoryMb: 0 }, measurable: true },
    { why: 'memory cannot be measured', task: {}, measurable: false },
  ])('when $why, and a kill is still explained', async ({ task, measurable }) => {
    const machine = new Machine(4, 4096, 3500);
    const { run, pass, waited, kills } = open(machine, task, measurable);
    for (const command of ['one', 'two', 'three']) void run({ command, cpuS: 100, mb: 300 });
    await pass(2);
    expect(waited).toEqual([]);
    expect(kills).toHaveLength(2);
  });

  it('while there is plenty of memory', async () => {
    const { swarm, waited } = open(new Machine(64, 262_144, 4000));
    await swarm(100, (member) => [small(), small(`python3 check-${String(member)}.py`), suite(1500)]);
    expect(waited).toEqual([]);
  });

  it('for long once the running ones of its kind stay small, though none of them has ended', async () => {
    const { run, pass, started } = open(new Machine(4, 16_000, 2500));
    for (let member = 0; member < 127; member += 1) void run({ command: 'sleep 600', cpuS: 0.01, mb: 1, neverEnds: true });
    await pass(1);
    expect(started.length).toBeLessThan(10);
    await pass(239);
    expect(started).toHaveLength(127);
  });

  it('that fits into what the user wants to keep free', async () => {
    const machine = new Machine(4, 4096, 3000);
    const task = { commandMinAvailableMemoryMb: 900 };
    const { run, pass, started } = open(machine, task);
    void run({ command: 'one', cpuS: 100, mb: 200 });
    void run({ command: 'two', cpuS: 100, mb: 200 });
    await pass(1);
    expect(started).toEqual(['one']);
    task.commandMinAvailableMemoryMb = 200;
    await pass(1);
    expect(started).toEqual(['one', 'two']);
  });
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
  expect(machine.spentLookingMs / performance.now()).toBeLessThan(0.05);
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
