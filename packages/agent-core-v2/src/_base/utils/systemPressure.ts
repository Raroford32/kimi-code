import { readFileSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';

import { readMemory } from '#/_base/utils/processMemory';

const BYTES_PER_MB = 1024 ** 2;

/** How busy the machine is. Undefined for what the system does not tell. */
export interface SystemPressure {
  readonly cpus: number;
  /** Threads that ran, were ready to run or waited for a disk, on average over the last minute. */
  readonly load: number;
  readonly availableMemoryMb: number | undefined;
  /** The share of the last ten seconds in which some thread of the machine waited for a CPU, for memory or for a disk. */
  readonly cpuWaitPercent: number | undefined;
  readonly memoryWaitPercent: number | undefined;
  readonly diskWaitPercent: number | undefined;
}

export function readSystemPressure(): SystemPressure {
  const rooms = readMemory();
  return {
    cpus: availableParallelism(),
    load: Math.round(loadavg()[0]!),
    availableMemoryMb: rooms.length === 0 ? undefined : Math.round(Math.min(...rooms.map(({ availableBytes }) => availableBytes)) / BYTES_PER_MB),
    cpuWaitPercent: readWaitPercent('cpu'),
    memoryWaitPercent: readWaitPercent('memory'),
    diskWaitPercent: readWaitPercent('io'),
  };
}

function readWaitPercent(resource: 'cpu' | 'memory' | 'io'): number | undefined {
  try {
    const share = /^some avg10=(\d+)/.exec(readFileSync(`/proc/pressure/${resource}`, 'utf8'))?.[1];
    return share === undefined ? undefined : Number(share);
  } catch {
    return undefined;
  }
}
