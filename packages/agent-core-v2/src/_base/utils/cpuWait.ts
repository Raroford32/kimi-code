import { readFileSync } from 'node:fs';

const NS_PER_MS = 1e6;

export interface MainThreadTime {
  /** How long the main thread of this process has run. */
  readonly ranMs: number;
  /** How long it was ready to run but had to wait for a CPU. */
  readonly waitedMs: number;
}

/** Undefined where the system does not tell, which is everywhere but on Linux. */
export function readMainThreadTime(): MainThreadTime | undefined {
  try {
    const [ranNs, waitedNs] = readFileSync('/proc/self/schedstat', 'utf8').split(' ').map(Number);
    if (ranNs === undefined || waitedNs === undefined || Number.isNaN(ranNs + waitedNs)) return undefined;
    return { ranMs: ranNs / NS_PER_MS, waitedMs: waitedNs / NS_PER_MS };
  } catch {
    return undefined;
  }
}

export function readCpuWaitMs(): number | undefined {
  return readMainThreadTime()?.waitedMs;
}
