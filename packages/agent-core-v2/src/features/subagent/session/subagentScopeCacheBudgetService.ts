import { getHeapStatistics } from 'node:v8';

import { Disposable } from '#/_base/di/lifecycle';
import { readMemory, watchLiveHeap } from '#/_base/utils/processMemory';

import { resolveSubagentScopeEvictTimeoutMs } from './subagentScopeCache';
import { HeapIdleScopeLimit, type HeapMonitor, type ISubagentScopeBudget } from './subagentScopeCacheBudget';
import { IdleScopePool } from './subagentScopeCachePool';

const processHeap: HeapMonitor = {
  onDidCollect: (listener) => watchLiveHeap((liveBytes) => {
    const availableBytes = Math.min(...readMemory().map((room) => room.availableBytes));
    listener({ liveBytes, limitBytes: Math.min(getHeapStatistics().heap_size_limit, liveBytes + availableBytes) });
  }),
};

export class SubagentScopeBudgetService extends Disposable implements ISubagentScopeBudget {
  declare readonly _serviceBrand: undefined;

  readonly pool: IdleScopePool;

  constructor(heap: HeapMonitor = processHeap) {
    super();
    const limit = new HeapIdleScopeLimit();
    this.pool = this._register(new IdleScopePool(limit, resolveSubagentScopeEvictTimeoutMs()));
    this._register(heap.onDidCollect((reading) => {
      limit.observe(reading);
    }));
  }
}
