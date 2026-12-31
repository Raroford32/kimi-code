import { cpuList } from '#/_base/utils/cpuLayout';
import type { SessionUses } from '#/app/commandAdmission/sessionUse';

export const MB = 1024 ** 2;
export const TICK_MS = 50;

export const FOR_EACH_CPU = 'one for each CPU';

export interface Work {
  readonly command: string;
  /** The CPU time that its threads share. */
  readonly cpuS: number;
  readonly mb: number;
  /** The CPU time after which the command has all of its memory. */
  readonly growS?: number;
  /** How many work at once. A tool that starts one for each CPU sees only those that the command may use at that moment. */
  readonly threads?: number | typeof FOR_EACH_CPU;
  /** CPU time that a single thread needs before the others start, and after they are done. */
  readonly firstS?: number;
  readonly lastS?: number;
  /** What each of the workers takes, and the CPU time it needs before it is of use. */
  readonly workerMb?: number;
  readonly workerS?: number;
  /** For how long it waits for something else before it does anything. */
  readonly waitS?: number;
  /** How long its subagent does other things before it runs the command. */
  readonly afterS?: number;
  /** What the command runs afterwards. */
  readonly next?: Work;
  readonly background?: boolean;
  readonly neverEnds?: boolean;
  readonly readOnly?: boolean;
}

export interface Process {
  part: Work;
  readonly end: (exitCode: number) => void;
  cpus: readonly number[] | undefined;
  startedAt: number;
  cpuS: number;
  /** What the part still has to do, one phase after the other. */
  left: { first: number; shared: number; last: number };
  /** How many the tool started. Undefined as long as it has not. */
  workers: number | undefined;
  threads: number;
  /** How many CPUs its threads keep busy. */
  speed: number;
  bytes: number;
}

/**
 * A machine that shares its cores between the threads of the commands, each only on the CPUs that its command may use,
 * and, like the kernel, kills the largest command when memory runs out.
 */
export class Machine {
  readonly processes = new Map<number, Process>();
  kills = 0;
  usedCpuS = 0;
  idleMs = 0;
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
  /**
   * Each command gets the same share of all CPUs, and what one cannot use goes to the others. So no CPU is idle while a
   * command could use it.
   */
  ideal = false;
  private pids = 100;
  private changed = true;

  constructor(readonly cores: number, readonly totalMb: number, public otherMb: number) {}

  get usedBytes(): number {
    return [...this.processes.values()].reduce((sum, { bytes }) => sum + bytes, this.otherMb * MB);
  }

  get usedCpus(): number {
    return [...this.processes.values()].reduce((sum, { speed }) => sum + speed, 0);
  }

  run(work: Work, end: Process['end'], cpus?: readonly number[]): number {
    this.pids += 1;
    this.processes.set(this.pids, { part: work, end, cpus, startedAt: performance.now(), cpuS: 0, left: phasesOf(work), workers: undefined, threads: 0, speed: 0, bytes: 0 });
    this.mostAtOnce = Math.max(this.mostAtOnce, this.processes.size);
    this.changed = true;
    return this.pids;
  }

  async moveProcesses(pids: readonly number[], cpus: readonly number[]): Promise<void> {
    for (const pid of pids) this.move(pid, cpus);
  }

  move(pid: number, cpus: readonly number[]): void {
    const process = this.processes.get(pid);
    if (process === undefined) return;
    process.cpus = cpus;
    this.changed = true;
  }

  tick(): void {
    for (const process of this.processes.values()) {
      const threads = this.threadsOf(process);
      this.changed ||= threads !== process.threads;
      process.threads = threads;
    }
    if (this.changed) this.schedule();
    this.changed = false;
    this.waitForCpu();
    for (const process of this.processes.values()) this.advance(process);
    this.idleMs += TICK_MS * Math.max(0, this.cores * (1 - this.takenByOthers) - this.ownCpus - this.usedCpus);
    while (this.usedBytes > this.totalMb * MB && this.processes.size > 0) {
      const [pid] = [...this.processes].toSorted(([, a], [, b]) => b.bytes - a.bytes)[0]!;
      this.kills += 1;
      this.end(pid, 137);
    }
    for (const [pid, process] of this.processes) if (this.isDone(process)) this.goOn(pid, process);
  }

  look(leaders: ReadonlySet<number>): SessionUses {
    this.spentLookingMs += this.lookMs;
    const uses = [...this.processes].filter(([pid]) => leaders.has(pid)).map(([pid, { bytes, cpuS, threads, cpus }]) => {
      const processes = [{ pid, cpus: cpuList(cpus ?? []) }];
      return [pid, { bytes, cpuMs: cpuS * 1000, runnable: threads, working: threads > 0, processes }] as const;
    });
    return { uses: new Map(uses), tookMs: this.lookMs };
  }

  end(pid: number, exitCode: number): void {
    const process = this.processes.get(pid)!;
    this.processes.delete(pid);
    this.changed = true;
    process.end(exitCode);
  }

  private threadsOf(process: Process): number {
    const { part, left, cpus } = process;
    if (performance.now() - process.startedAt < (part.waitS ?? 0) * 1000) return 0;
    if (left.first > 0) return 1;
    if (process.workers === undefined) {
      process.workers = part.threads === FOR_EACH_CPU ? cpus?.length ?? this.cores : part.threads ?? 1;
      left.shared += process.workers * (part.workerS ?? 0);
    }
    if (left.shared > 0) return process.workers;
    return left.last > 0 ? 1 : 0;
  }

  private waitForCpu(): void {
    const busy = [...this.processes.values()].filter(({ threads }) => threads > 0);
    const threads = busy.reduce((sum, process) => sum + process.threads, 0);
    const load = this.keepsFree ? 0 : threads / this.cores / 100;
    const pauses = this.pauseMs > 0 && Math.floor(performance.now() / this.pauseMs) % 2 === 1;
    if (pauses) return;
    this.waitedMs += TICK_MS * Math.max(this.takenByOthers, threads < this.cores ? 0 : this.waitsForCommands, load / (1 + load), Math.min(0.9, busy.length * this.waitsForEach));
  }

  private schedule(): void {
    const left = (this.cores - this.ownCpus) * (1 - this.takenByOthers);
    const busy = [...this.processes.values()].filter(({ threads }) => threads > 0);
    for (const process of this.processes.values()) process.speed = 0;
    if (this.ideal) shareEqually(busy, left);
    else shareByThreads(busy, this.cores, left / this.cores);
  }

  private advance(process: Process): void {
    const { part, left, workers = 0 } = process;
    const cpuS = process.speed * (TICK_MS / 1000);
    this.usedCpuS += cpuS;
    process.cpuS += cpuS;
    if (left.first > 0) left.first -= cpuS;
    else if (left.shared > 0) left.shared -= cpuS;
    else left.last -= cpuS;
    process.bytes = (part.mb * Math.min(1, process.cpuS / (part.growS ?? 0.1)) + workers * (part.workerMb ?? 0)) * MB;
  }

  private isDone({ part, left, workers }: Process): boolean {
    return workers !== undefined && left.first <= 0 && left.shared <= 0 && left.last <= 0 && part.neverEnds !== true;
  }

  private goOn(pid: number, process: Process): void {
    const { next } = process.part;
    if (next === undefined) {
      this.end(pid, 0);
      return;
    }
    Object.assign(process, { part: next, startedAt: performance.now(), left: phasesOf(next), workers: undefined });
    this.changed = true;
  }
}

function phasesOf({ firstS = 0, cpuS, lastS = 0 }: Work): Process['left'] {
  return { first: firstS, shared: cpuS, last: lastS };
}

function shareEqually(busy: readonly Process[], cpus: number): void {
  let left = cpus;
  for (const [index, process] of busy.toSorted((a, b) => a.threads - b.threads).entries()) {
    process.speed = Math.min(process.threads, left / (busy.length - index));
    left -= process.speed;
  }
}

/** Spreads the threads over the least busy CPUs that they may use, the most confined ones first, as the kernel does in the end. */
function shareByThreads(busy: readonly Process[], cores: number, speedOfCpu: number): void {
  const load = new Float64Array(cores);
  const everywhere = Array.from({ length: cores }, (_, cpu) => cpu);
  const placed = busy.toSorted((a, b) => (a.cpus?.length ?? cores) - (b.cpus?.length ?? cores)).map((process) => {
    const cpus = process.cpus ?? everywhere;
    const level = levelOf(process.threads, cpus.map((cpu) => load[cpu]!));
    const threads = cpus.map((cpu) => Math.max(0, level - load[cpu]!));
    for (const [index, cpu] of cpus.entries()) load[cpu]! += threads[index]!;
    return { process, cpus, threads };
  });
  for (const { process, cpus, threads } of placed) {
    process.speed = cpus.reduce((sum, cpu, index) => sum + (threads[index]! > 0 ? threads[index]! * Math.min(1, speedOfCpu / load[cpu]!) : 0), 0);
  }
}

/** Up to where the threads fill these CPUs, when they go to the least busy ones first. */
function levelOf(threads: number, loads: readonly number[]): number {
  const sorted = loads.toSorted((a, b) => a - b);
  let left = threads;
  for (const [index, load] of sorted.entries()) {
    const room = ((sorted[index + 1] ?? Number.POSITIVE_INFINITY) - load) * (index + 1);
    if (room >= left) return load + left / (index + 1);
    left -= room;
  }
  return sorted.at(-1)!;
}
