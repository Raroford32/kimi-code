import { readFileSync } from 'node:fs';

const NS_PER_MS = 1e6;

/**
 * For how long the main thread of this process was ready to run but had to wait for a CPU, since the process started.
 * Undefined where the system does not tell, which is everywhere but on Linux.
 */
export function readCpuWaitMs(): number | undefined {
  try {
    const waitedNs = Number(readFileSync('/proc/self/schedstat', 'utf8').split(' ')[1]);
    return Number.isNaN(waitedNs) ? undefined : waitedNs / NS_PER_MS;
  } catch {
    return undefined;
  }
}
