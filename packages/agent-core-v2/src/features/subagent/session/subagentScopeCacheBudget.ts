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

// A full collection can stop the server for up to 0.5 ms per MB of live data, however large the heap is: 180 ms at 400 MB, 400 ms at 950 MB and 750 ms at 1.5 GB were measured. Idle agents must not take it beyond 0.2 s.
const LIVE_BYTES_WITH_SHORT_PAUSES = 400 * 1024 * 1024;

// Measured on idle agents with journals from 1 KB to 20 MB.
const IDLE_SCOPE_BASE_BYTES = 1.3 * 1024 * 1024;
const IDLE_SCOPE_BYTES_PER_JOURNAL_BYTE = 1.2;

export function idleScopeBytes(journalBytes: number): number {
  return IDLE_SCOPE_BASE_BYTES + journalBytes * IDLE_SCOPE_BYTES_PER_JOURNAL_BYTE;
}

export class HeapIdleScopeLimit implements IdleScopeLimit {
  private readonly exceededEmitter = new Emitter<void>();
  readonly onDidExceed = this.exceededEmitter.event;
  private overBytes = Number.NEGATIVE_INFINITY;

  // Full collections are rare: 200 agents and more finish between two of them. What the agents loaded since the last one take up is not in its reading, and counted here.
  private loadedSince = new WeakMap<object, number>();

  observe({ liveBytes, limitBytes }: HeapReading): void {
    this.loadedSince = new WeakMap();
    this.overBytes = liveBytes - Math.min(limitBytes * LIVE_HEAP_SHARE, LIVE_BYTES_WITH_SHORT_PAUSES);
    if (this.overBytes > 0) this.exceededEmitter.fire();
  }

  exceeded(_idle: number, leaving: ReadonlySet<IdleScope>): boolean {
    let over = this.overBytes;
    for (const scope of leaving) over -= scope.bytes;
    return over > 0;
  }

  loaded(agent: object): void {
    this.loadedSince.set(agent, 0);
  }

  becameIdle({ agent, bytes }: IdleScope): void {
    const counted = this.loadedSince.get(agent);
    if (counted === undefined) return;
    this.loadedSince.set(agent, bytes);
    this.overBytes += bytes - counted;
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
