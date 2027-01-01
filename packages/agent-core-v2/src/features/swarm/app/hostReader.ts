import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';

import type { IDisposable } from '#/_base/di/lifecycle';
import { readMemory, watchLiveHeap, type MemoryRoom } from '#/_base/utils/processMemory';

const LOOP_DELAY_RESOLUTION_MS = 20;
const NS_PER_MS = 1e6;

export interface HostReading {
  readonly liveHeapPercent: number | undefined;
  readonly heapLimitBytes: number;
  readonly heapCollections: number;
  readonly memory: readonly MemoryRoom[];
  /** The longest that the event loop was late since the last reading. The mean hides freezes: it was 20 ms for one of half a second. */
  readonly loopDelayMs: number;
  /** The share of that time in which the event loop was not idle, which includes waiting for a CPU. */
  readonly loopBusyPercent: number;
}

export interface HostReader extends IDisposable {
  read(): HostReading;
}

export function openHostReader(): HostReader {
  let liveHeapBytes: number | undefined;
  let heapCollections = 0;
  const liveHeap = watchLiveHeap((liveBytes) => {
    liveHeapBytes = liveBytes;
    heapCollections += 1;
  });
  const loopDelay = monitorEventLoopDelay({ resolution: LOOP_DELAY_RESOLUTION_MS });
  loopDelay.enable();
  let readAt = performance.now();
  let loopUse = performance.eventLoopUtilization();

  const takeLoop = (): Pick<HostReading, 'loopDelayMs' | 'loopBusyPercent'> => {
    const now = performance.now();
    const delayMs = loopDelay.count === 0 ? now - readAt : loopDelay.max / NS_PER_MS;
    loopDelay.reset();
    readAt = now;
    const before = loopUse;
    loopUse = performance.eventLoopUtilization();
    return {
      loopDelayMs: Math.max(0, delayMs - LOOP_DELAY_RESOLUTION_MS),
      loopBusyPercent: performance.eventLoopUtilization(loopUse, before).utilization * 100,
    };
  };

  return {
    read: () => {
      const { heap_size_limit: heapLimitBytes } = getHeapStatistics();
      return {
        liveHeapPercent: liveHeapBytes === undefined ? undefined : (liveHeapBytes / heapLimitBytes) * 100,
        heapLimitBytes,
        heapCollections,
        memory: readMemory(),
        ...takeLoop(),
      };
    },
    dispose: () => {
      liveHeap.dispose();
      loopDelay.disable();
    },
  };
}
