import { readFileSync, writeFileSync } from 'node:fs';
import { posix } from 'node:path';

import { cgroupDirectories } from '#/_base/utils/processMemory';

const RETRY_INTERVAL_MS = 20;

type ReadFile = NonNullable<Parameters<typeof cgroupDirectories>[0]>;

/** Outside of any cpu cgroup, Linux divides CPU time between sessions first, and `nice` only counts inside a session. */
export function sessionsShareCpuTime(read: ReadFile = readText): boolean {
  if (read('/proc/sys/kernel/sched_autogroup_enabled')?.trim() !== '1') return false;
  const legacyGroup = /^\d+:(?:[^:]*,)?cpu(?:,[^:]*)?:(.+)$/m.exec(read('/proc/self/cgroup') ?? '')?.[1];
  if (legacyGroup !== undefined) return legacyGroup === '/';
  return cgroupDirectories(read).every((directory) => read(posix.join(directory, 'cpu.weight')) === undefined);
}

/**
 * Lowers the share of the sessions that commands run in, the longest-running first.
 * The system accepts only about ten changes a second, so most short commands end before their turn.
 */
export class SessionShares {
  private readonly waiting = new Set<number>();
  private timer: NodeJS.Timeout | undefined;

  lower(leader: number): void {
    this.waiting.add(leader);
    this.timer ??= setInterval(() => this.lowerNext(), RETRY_INTERVAL_MS).unref();
  }

  forget(leader: number): void {
    this.waiting.delete(leader);
    if (this.waiting.size > 0) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private lowerNext(): void {
    const [leader] = this.waiting;
    if (leader === undefined) return;
    try {
      writeFileSync(`/proc/${leader}/autogroup`, '19');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EAGAIN') return;
    }
    this.forget(leader);
  }
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}
