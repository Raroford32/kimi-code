import { readFileSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';
import { posix } from 'node:path';
import { constants, monitorEventLoopDelay, performance, PerformanceObserver } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';

import type { IDisposable } from '#/_base/di/lifecycle';

const LOOP_DELAY_RESOLUTION_MS = 20;
const NS_PER_MS = 1e6;

export interface MemoryRoom {
  readonly availableBytes: number;
  readonly totalBytes: number;
}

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
  // Most of the heap in use is garbage that has not been collected yet. Only a full collection shows what is live.
  const collections = new PerformanceObserver((list) => {
    for (const { detail } of list.getEntries() as readonly { readonly detail?: unknown }[]) {
      if ((detail as { readonly kind?: number } | undefined)?.kind !== constants.NODE_PERFORMANCE_GC_MAJOR) continue;
      liveHeapBytes = getHeapStatistics().used_heap_size;
      heapCollections += 1;
    }
  });
  collections.observe({ entryTypes: ['gc'] });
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
      collections.disconnect();
      loopDelay.disable();
    },
  };
}

function readMemory(): MemoryRoom[] {
  // macOS counts only untouched pages as free, which says nothing about how much a process can still get.
  if (process.platform === 'darwin') return [];
  const host = { availableBytes: freemem(), totalBytes: totalmem() };
  return process.platform === 'linux' ? [host, ...cgroupMemory(readText)] : [host];
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

interface CgroupLayout {
  readonly membership: RegExp;
  readonly root: string;
  readonly limits: readonly string[];
  readonly usage: string;
  readonly cache: readonly string[];
}

const CGROUP_LAYOUTS: readonly CgroupLayout[] = [
  {
    membership: /^0::(\/.*)$/m,
    root: '/sys/fs/cgroup',
    limits: ['memory.max', 'memory.high'],
    usage: 'memory.current',
    cache: ['active_file', 'inactive_file', 'slab_reclaimable'],
  },
  {
    membership: /^\d+:(?:[^:]*,)?memory(?:,[^:]*)?:(\/.*)$/m,
    root: '/sys/fs/cgroup/memory',
    limits: ['memory.limit_in_bytes'],
    usage: 'memory.usage_in_bytes',
    cache: ['total_active_file', 'total_inactive_file'],
  },
];

/**
 * The room left under every memory limit that applies to this process. `process.availableMemory()` looks only at the
 * process's own cgroup and counts cached files and directories as used, so it reports hardly any room after a lot of
 * file access.
 */
export function cgroupMemory(read: (path: string) => string | undefined): MemoryRoom[] {
  const membership = read('/proc/self/cgroup') ?? '';
  return CGROUP_LAYOUTS.flatMap((layout) => {
    const own = layout.membership.exec(membership)?.[1];
    if (own === undefined) return [];
    const rooms: MemoryRoom[] = [];
    for (let path = own; ; path = posix.dirname(path)) {
      const room = roomIn(posix.join(layout.root, path), layout, read);
      if (room !== undefined) rooms.push(room);
      if (path === '/') return rooms;
    }
  });
}

function roomIn(directory: string, layout: CgroupLayout, read: (path: string) => string | undefined): MemoryRoom | undefined {
  const numberIn = (file: string): number => Number.parseInt(read(posix.join(directory, file)) ?? '', 10);
  const totalBytes = Math.min(...layout.limits.map(numberIn).filter((limit) => limit < Number.MAX_SAFE_INTEGER));
  const usedBytes = numberIn(layout.usage);
  if (!Number.isFinite(totalBytes) || !Number.isFinite(usedBytes)) return undefined;
  const stat = read(posix.join(directory, 'memory.stat')) ?? '';
  const cachedBytes = layout.cache.reduce((sum, name) => sum + Number(new RegExp(`^${name} (\\d+)$`, 'm').exec(stat)?.[1] ?? 0), 0);
  return { availableBytes: Math.max(0, totalBytes - usedBytes + cachedBytes), totalBytes };
}
