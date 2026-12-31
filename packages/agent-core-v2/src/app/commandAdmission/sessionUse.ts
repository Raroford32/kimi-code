import { closeSync, openSync, readdirSync, readSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';

const BYTES_PER_KB = 1024;
const MS_PER_TICK = 10;
const READ_BUFFER = Buffer.allocUnsafe(8192);

const LONGEST_SLICE_MS = 4;
const REMEMBER_KERNEL_THREADS_MS = 30_000;

export interface SessionUse {
  readonly bytes: number;
  readonly cpuMs: number;
  /** How many of its processes use a CPU or wait for their turn on one. */
  readonly runnable: number;
  /** Whether a process uses the CPU, waits for its turn on it or waits for a disk. */
  readonly working: boolean;
  readonly processes: readonly SessionProcess[];
}

export interface SessionProcess {
  readonly pid: number;
  /** The CPUs it may use, such as `0-7,64-71`. */
  readonly cpus: string;
}

interface MeasuredUse extends SessionUse {
  readonly processes: SessionProcess[];
}

export interface SessionUses {
  readonly uses: ReadonlyMap<number, SessionUse>;
  /** For how long measuring kept this process from anything else. */
  readonly tookMs: number;
}

/** Measures what the commands of agents take. Each of them is the leader of its own session. */
export class SessionMeter {
  // Machines with many CPUs have thousands of them.
  private readonly kernelThreads = new Set<string>();
  private forgetAt = 0;

  constructor(private readonly longestSliceMs = LONGEST_SLICE_MS) {}

  /**
   * The memory and the CPU time that all processes of each of these sessions take. Memory that the kernel can drop, such
   * as the code of the programs, does not count. This reads every process of the machine, a few at a time.
   */
  async measure(leaders: ReadonlySet<number>): Promise<SessionUses> {
    let sliceStart = performance.now();
    let tookMs = 0;
    if (sliceStart >= this.forgetAt) {
      this.kernelThreads.clear();
      this.forgetAt = sliceStart + REMEMBER_KERNEL_THREADS_MS;
    }
    const uses = new Map<number, MeasuredUse>();
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry) || (this.kernelThreads.has(entry) && !leaders.has(Number(entry)))) continue;
      this.add(entry, leaders, uses);
      const sliceMs = performance.now() - sliceStart;
      if (sliceMs < this.longestSliceMs) continue;
      tookMs += sliceMs;
      await nextTurn();
      sliceStart = performance.now();
    }
    return { uses, tookMs: tookMs + performance.now() - sliceStart };
  }

  private add(pid: string, leaders: ReadonlySet<number>, uses: Map<number, MeasuredUse>): void {
    const stat = readText(`/proc/${pid}/stat`);
    if (stat === undefined) return;
    // The name of the program comes first and can contain spaces and parentheses.
    const [state = '', ...numbers] = stat.slice(stat.lastIndexOf(')') + 2).split(' ', 15);
    const [, , session = 0, , , , , , , , ...ticks] = numbers.map(Number);
    if (session === 0) this.kernelThreads.add(pid);
    if (!leaders.has(session)) return;
    const status = readText(`/proc/${pid}/status`) ?? '';
    const before = uses.get(session);
    const processes = before?.processes ?? [];
    processes.push({ pid: Number(pid), cpus: /^Cpus_allowed_list:\s+(\S+)$/m.exec(status)?.[1] ?? '' });
    uses.set(session, {
      bytes: (before?.bytes ?? 0) + (kbIn(status, 'RssAnon') + kbIn(status, 'RssShmem')) * BYTES_PER_KB,
      cpuMs: (before?.cpuMs ?? 0) + ticks.reduce((sum, count) => sum + count, 0) * MS_PER_TICK,
      runnable: (before?.runnable ?? 0) + (state === 'R' ? 1 : 0),
      working: before?.working === true || state === 'R' || state === 'D',
      processes,
    });
  }
}

function kbIn(status: string, name: string): number {
  return Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm').exec(status)?.[1] ?? 0);
}

function readText(path: string): string | undefined {
  let file: number | undefined;
  try {
    file = openSync(path, 'r');
    return READ_BUFFER.toString('latin1', 0, readSync(file, READ_BUFFER, 0, READ_BUFFER.length, 0));
  } catch {
    return undefined;
  } finally {
    if (file !== undefined) closeSync(file);
  }
}
