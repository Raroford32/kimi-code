import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import { Emitter, type Event } from '#/_base/event';

import type { IdleScope, IdleScopeLimit, IdleScopePool } from './subagentScopeCachePool';

export interface HeapReading {
  /** In use right after a full collection, so without garbage. */
  readonly liveBytes: number;

  /** How large the heap can get. */
  readonly limitBytes: number;
}

export interface HeapMonitor {
  readonly onDidCollect: Event<HeapReading>;
}

// Below half of the limit the heap can double before it runs out, so collections stay rare and a burst of work fits. Above it, idle agents give way.
const LIVE_HEAP_SHARE = 0.5;

// Up to about 450 MB V8 finds the live data on its worker threads, and a full collection takes 40 ms of the main thread at most. Beyond that the main thread has to help, in one go: 275 ms at 540 MB, 776 ms at 1.5 GB. A larger heap does not change this, so it must not keep more idle agents.
const LIVE_BYTES_COLLECTED_IN_BACKGROUND = 400 * 1024 * 1024;

// Measured on idle agents with journals from 1 KB to 20 MB.
const IDLE_SCOPE_BASE_BYTES = 1.3 * 1024 * 1024;
const IDLE_SCOPE_BYTES_PER_JOURNAL_BYTE = 1.2;

export function idleScopeBytes(journalBytes: number): number {
  return IDLE_SCOPE_BASE_BYTES + journalBytes * IDLE_SCOPE_BYTES_PER_JOURNAL_BYTE;
}

export class HeapIdleScopeLimit implements IdleScopeLimit {
  private readonly exceededEmitter = new Emitter<void>();
  readonly onDidExceed = this.exceededEmitter.event;
  private overBytes = 0;

  observe({ liveBytes, limitBytes }: HeapReading): void {
    this.overBytes = liveBytes - Math.min(limitBytes * LIVE_HEAP_SHARE, LIVE_BYTES_COLLECTED_IN_BACKGROUND);
    if (this.overBytes > 0) this.exceededEmitter.fire();
  }

  exceeded(_idle: number, leaving: ReadonlySet<IdleScope>): boolean {
    let over = this.overBytes;
    for (const scope of leaving) over -= scope.bytes;
    return over > 0;
  }

  released(scope: IdleScope): void {
    this.overBytes -= scope.bytes;
  }
}

/** The idle subagent scopes of every session in this process. They share one heap, so the one unused for longest goes first, whichever session it belongs to. */
export interface ISubagentScopeBudget {
  readonly _serviceBrand: undefined;

  readonly pool: IdleScopePool;
}

export const ISubagentScopeBudget: ServiceIdentifier<ISubagentScopeBudget> =
  createDecorator<ISubagentScopeBudget>('subagentScopeBudget');
