import { stat } from 'node:fs';
import { availableParallelism } from 'node:os';

export const FILE_THREADS_ENV = 'UV_THREADPOOL_SIZE';

// The maximum that Node accepts.
const MOST_THREADS = 1024;
const FEWEST_THREADS = 64;
const THREADS_PER_CPU = 4;

export function fileThreadsFor(cpus: number): number {
  return Math.min(MOST_THREADS, Math.max(FEWEST_THREADS, cpus * THREADS_PER_CPU));
}

/**
 * All file operations and name lookups of a process share a set of threads, and Node starts only 4 of them on any machine.
 * Each write to a session log keeps one busy until the disk has the data. With many agents and a slow disk, everything else waits for that.
 *
 * Node reads the number when the first of these operations begins, so this has to come before all of them.
 * After that the variable can go, so that the commands of agents start without it.
 */
export function startFileThreads(): void {
  if (process.env[FILE_THREADS_ENV] !== undefined) return;
  process.env[FILE_THREADS_ENV] = String(fileThreadsFor(availableParallelism()));
  stat(process.execPath, () => {});
  delete process.env[FILE_THREADS_ENV];
}
