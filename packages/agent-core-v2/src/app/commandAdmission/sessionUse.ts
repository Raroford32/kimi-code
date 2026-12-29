import { closeSync, openSync, readdirSync, readSync } from 'node:fs';

const BYTES_PER_KB = 1024;
const MS_PER_TICK = 10;
const READ_BUFFER = Buffer.allocUnsafe(8192);

export interface SessionUse {
  readonly bytes: number;
  readonly cpuMs: number;
  /** Whether a process uses the CPU, waits for its turn on it or waits for a disk. */
  readonly working: boolean;
}

/**
 * The memory and the CPU time that all processes of each of these sessions take. A command of an agent is the leader of
 * its own session. Memory that the kernel can drop, such as the code of the programs, does not count.
 */
export function measureSessions(leaders: ReadonlySet<number>): ReadonlyMap<number, SessionUse> {
  const uses = new Map<number, SessionUse>();
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = readText(`/proc/${entry}/stat`);
    if (stat === undefined) continue;
    // The name of the program comes first and can contain spaces and parentheses.
    const [state = '', ...numbers] = stat.slice(stat.lastIndexOf(')') + 2).split(' ', 15);
    const [, , session = 0, , , , , , , , ...ticks] = numbers.map(Number);
    if (!leaders.has(session)) continue;
    const status = readText(`/proc/${entry}/status`) ?? '';
    const before = uses.get(session);
    uses.set(session, {
      bytes: (before?.bytes ?? 0) + (kbIn(status, 'RssAnon') + kbIn(status, 'RssShmem')) * BYTES_PER_KB,
      cpuMs: (before?.cpuMs ?? 0) + ticks.reduce((sum, count) => sum + count, 0) * MS_PER_TICK,
      working: before?.working === true || state === 'R' || state === 'D',
    });
  }
  return uses;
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
