import { performance, PerformanceObserver, type EventLoopUtilization } from 'node:perf_hooks';

import type { IDisposable } from '#/_base/di/lifecycle';
import { readMainThreadTime, type MainThreadTime } from '#/_base/utils/cpuWait';

// A freeze can look shorter than it was by up to this much, because it starts between two ticks.
const TICK_MS = 100;

/** How long the event loop could not react, and what the main thread did in that time. */
export interface EventLoopFreeze {
  readonly ms: number;
  /** It ran code of this process. Where the system does not tell the next two apart, they are part of this. */
  readonly workMs: number;
  /** It was ready to run, but other threads had the CPUs. */
  readonly cpuWaitMs: number | undefined;
  /** It waited for something else: a disk, memory that has to be freed first, or a lock. */
  readonly blockedMs: number | undefined;
  readonly garbageCollectionMs: number;
}

interface Tick {
  readonly at: number;
  readonly loop: EventLoopUtilization;
  readonly thread: MainThreadTime | undefined;
}

interface Collection {
  readonly startTime: number;
  readonly duration: number;
}

export function watchEventLoopFreezes(longerThanMs: number, listener: (freeze: EventLoopFreeze) => void): IDisposable {
  let collections: Collection[] = [];
  const observer = new PerformanceObserver((list) => {
    collections.push(...list.getEntries());
  });
  observer.observe({ entryTypes: ['gc'] });
  let last = takeTick();
  let frozen: readonly [Tick, Tick] | undefined;
  const timer = setInterval(() => {
    const now = takeTick();
    // Node reports a garbage collection only after the event loop went on, so a freeze is explained one tick later.
    if (frozen !== undefined) listener(explain(...frozen, collections));
    collections = collections.filter(({ startTime, duration }) => startTime + duration > last.at);
    frozen = now.at - last.at - TICK_MS >= longerThanMs ? [last, now] : undefined;
    last = now;
  }, TICK_MS);
  timer.unref();
  return {
    dispose: () => {
      clearInterval(timer);
      observer.disconnect();
    },
  };
}

function takeTick(): Tick {
  return { at: performance.now(), loop: performance.eventLoopUtilization(), thread: readMainThreadTime() };
}

function explain(from: Tick, to: Tick, collections: readonly Collection[]): EventLoopFreeze {
  const ms = to.at - from.at - TICK_MS;
  const busyMs = performance.eventLoopUtilization(to.loop, from.loop).active;
  const garbageCollectionMs = collections.reduce((sum, { startTime, duration }) => sum + Math.max(0, Math.min(startTime + duration, to.at) - Math.max(startTime, from.at)), 0);
  if (from.thread === undefined || to.thread === undefined) {
    return { ms, workMs: Math.max(0, busyMs - garbageCollectionMs), cpuWaitMs: undefined, blockedMs: undefined, garbageCollectionMs };
  }
  const workMs = Math.max(0, to.thread.ranMs - from.thread.ranMs - garbageCollectionMs);
  const cpuWaitMs = to.thread.waitedMs - from.thread.waitedMs;
  return { ms, workMs, cpuWaitMs, blockedMs: Math.max(0, busyMs - workMs - cpuWaitMs - garbageCollectionMs), garbageCollectionMs };
}
