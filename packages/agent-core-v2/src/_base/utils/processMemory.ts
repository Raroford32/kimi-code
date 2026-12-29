import { readFileSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';
import { posix } from 'node:path';
import { constants, PerformanceObserver, type PerformanceEntry } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';

import type { IDisposable } from '#/_base/di/lifecycle';

// The supervisor of the web server loads this module before the engine, so it may import only node builtins and types.

export interface MemoryRoom {
  readonly availableBytes: number;
  readonly totalBytes: number;
}

type ReadFile = (path: string) => string | undefined;

interface CgroupLayout {
  readonly membership: RegExp;
  readonly root: string;
  readonly limits: readonly string[];
  readonly usage: string;
  readonly cache: readonly string[];
  readonly events: string;
}

// Only one version has the memory controller. Where both are mounted, it is version 1 if that one lists it.
const CGROUP_LAYOUTS: readonly CgroupLayout[] = [
  {
    membership: /^\d+:(?:[^:]*,)?memory(?:,[^:]*)?:(\/.*)$/m,
    root: '/sys/fs/cgroup/memory',
    limits: ['memory.limit_in_bytes'],
    usage: 'memory.usage_in_bytes',
    cache: ['total_active_file', 'total_inactive_file'],
    events: 'memory.oom_control',
  },
  {
    membership: /^0::(\/.*)$/m,
    root: '/sys/fs/cgroup',
    limits: ['memory.max', 'memory.high'],
    usage: 'memory.current',
    cache: ['active_file', 'inactive_file', 'slab_reclaimable'],
    events: 'memory.events',
  },
];

/** The memory left on the machine and under every cgroup limit that applies to this process. */
export function readMemory(): MemoryRoom[] {
  // macOS counts only untouched pages as free, which says nothing about how much a process can still get.
  if (process.platform === 'darwin') return [];
  const machine = { availableBytes: freemem(), totalBytes: totalmem() };
  return process.platform === 'linux' ? [machine, ...cgroupMemory()] : [machine];
}

/**
 * The room left under every memory limit that applies to this process. `process.availableMemory()` looks only at the
 * process's own cgroup and counts cached files and directories as used, so it reports hardly any room after a lot of
 * file access.
 */
export function cgroupMemory(read: ReadFile = readText): MemoryRoom[] {
  const cgroup = memoryCgroup(read);
  return cgroup?.directories.flatMap((directory) => roomIn(directory, cgroup.layout, read) ?? []) ?? [];
}

/** The directories of the memory cgroups this process is in, from its own up to the root. */
export function cgroupDirectories(read: ReadFile = readText): string[] {
  return memoryCgroup(read)?.directories ?? [];
}

/**
 * How many processes the kernel has killed for lack of memory: those in the cgroup of this process, which are the ones
 * it started, or those on the whole machine where that is not counted.
 */
export function readOutOfMemoryKills(read: ReadFile = readText): number {
  const cgroup = memoryCgroup(read);
  const events = cgroup === undefined ? undefined : read(posix.join(cgroup.directories[0]!, cgroup.layout.events));
  const kills = /^oom_kill (\d+)$/m.exec(events ?? read('/proc/vmstat') ?? '')?.[1];
  return Number(kills ?? 0);
}

/**
 * Calls the listener after each full collection with the bytes still in use. At any other time, most of the heap in use
 * is garbage that has not been collected yet.
 */
export function watchLiveHeap(listener: (liveBytes: number) => void): IDisposable {
  const collections = new PerformanceObserver((list) => {
    if (list.getEntries().some(isFullCollection)) listener(getHeapStatistics().used_heap_size);
  });
  collections.observe({ entryTypes: ['gc'] });
  return {
    dispose: () => {
      collections.disconnect();
    },
  };
}

function isFullCollection(entry: PerformanceEntry & { readonly detail?: unknown }): boolean {
  return (entry.detail as { readonly kind?: number } | undefined)?.kind === constants.NODE_PERFORMANCE_GC_MAJOR;
}

function memoryCgroup(read: ReadFile): { readonly layout: CgroupLayout; readonly directories: string[] } | undefined {
  const membership = read('/proc/self/cgroup') ?? '';
  for (const layout of CGROUP_LAYOUTS) {
    const own = layout.membership.exec(membership)?.[1];
    if (own !== undefined) return { layout, directories: directoriesUpTo(layout.root, own) };
  }
  return undefined;
}

// A process that was moved into a container from outside sees its own path as `/../../name`.
function directoriesUpTo(root: string, own: string): string[] {
  const directories: string[] = [];
  for (let path = posix.normalize(own); path !== '/'; path = posix.dirname(path)) directories.push(posix.join(root, path));
  return [...directories, root];
}

function roomIn(directory: string, layout: CgroupLayout, read: ReadFile): MemoryRoom | undefined {
  const numberIn = (file: string): number => Number.parseInt(read(posix.join(directory, file)) ?? '', 10);
  const totalBytes = Math.min(...layout.limits.map(numberIn).filter((limit) => limit < Number.MAX_SAFE_INTEGER));
  const usedBytes = numberIn(layout.usage);
  if (!Number.isFinite(totalBytes) || !Number.isFinite(usedBytes)) return undefined;
  const stat = read(posix.join(directory, 'memory.stat')) ?? '';
  const cachedBytes = layout.cache.reduce((sum, name) => sum + Number(new RegExp(`^${name} (\\d+)$`, 'm').exec(stat)?.[1] ?? 0), 0);
  return { availableBytes: Math.max(0, totalBytes - usedBytes + cachedBytes), totalBytes };
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}
