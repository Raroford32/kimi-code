import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';

import type { IDisposable } from '#/_base/di/lifecycle';
import { readMemory, watchLiveHeap, type MemoryRoom } from '#/_base/utils/processMemory';

const LOOP_DELAY_RESOLUTION_MS = 20;
const NS_PER_MS = 1e6;

export interface HostReading {
  readonly liveHeapPercent: number | undefined;
  readonly heapCollections: number;
  readonly memory: readonly MemoryRoom[];
  readonly loopDelayMs: number;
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

  const takeLoopDelayMs = (): number => {
    const now = performance.now();
    const elapsedMs = now - readAt;
    readAt = now;
    const delayMs = loopDelay.count === 0 ? elapsedMs : loopDelay.mean / NS_PER_MS;
    loopDelay.reset();
    return Math.max(0, delayMs - LOOP_DELAY_RESOLUTION_MS);
  };

  return {
    read: () => ({
      liveHeapPercent: liveHeapBytes === undefined
        ? undefined
        : (liveHeapBytes / getHeapStatistics().heap_size_limit) * 100,
      heapCollections,
      memory: readMemory(),
      loopDelayMs: takeLoopDelayMs(),
    }),
    dispose: () => {
      liveHeap.dispose();
      loopDelay.disable();
    },
  };
}
