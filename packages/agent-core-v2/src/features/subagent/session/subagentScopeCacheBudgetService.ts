import { constants, PerformanceObserver, type PerformanceEntry } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';

import { Disposable } from '#/_base/di/lifecycle';
import { Emitter } from '#/_base/event';

import { resolveSubagentScopeEvictTimeoutMs } from './subagentScopeCache';
import {
  HeapIdleScopeLimit,
  type HeapMonitor,
  type HeapReading,
  type ISubagentScopeBudget,
} from './subagentScopeCacheBudget';
import { IdleScopePool } from './subagentScopeCachePool';

export class SubagentScopeBudgetService extends Disposable implements ISubagentScopeBudget {
  declare readonly _serviceBrand: undefined;

  readonly pool: IdleScopePool;

  constructor(monitor?: HeapMonitor) {
    super();
    const limit = new HeapIdleScopeLimit();
    this.pool = this._register(new IdleScopePool(limit, resolveSubagentScopeEvictTimeoutMs()));
    const heap = monitor ?? this._register(new ProcessHeapMonitor());
    this._register(heap.onDidCollect((reading) => {
      limit.observe(reading);
    }));
  }
}

class ProcessHeapMonitor extends Disposable implements HeapMonitor {
  private readonly collected = this._register(new Emitter<HeapReading>());
  readonly onDidCollect = this.collected.event;

  constructor() {
    super();
    const observer = new PerformanceObserver((list) => {
      if (list.getEntries().some(isFullCollection)) this.collected.fire(readHeap());
    });
    observer.observe({ entryTypes: ['gc'] });
    this._register({
      dispose: () => {
        observer.disconnect();
      },
    });
  }
}

function isFullCollection(entry: PerformanceEntry): boolean {
  const detail = (entry as PerformanceEntry & { readonly detail?: { readonly kind?: number } }).detail;
  return detail?.kind === constants.NODE_PERFORMANCE_GC_MAJOR;
}

function readHeap(): HeapReading {
  const { used_heap_size: liveBytes, heap_size_limit: heapLimit } = getHeapStatistics();
  return { liveBytes, limitBytes: Math.min(heapLimit, liveBytes + availableMemory()) };
}

// Only Linux counts memory that caches would give back as available. Elsewhere the number is far too low to act on.
function availableMemory(): number {
  return process.platform === 'linux' ? process.availableMemory() : Number.POSITIVE_INFINITY;
}
