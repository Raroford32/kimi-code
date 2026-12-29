import { Disposable } from '#/_base/di/lifecycle';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { Event } from '#/_base/event';

export interface IdleScope {
  /** The loaded agent. It stays the same while the agent runs and becomes idle again. */
  readonly agent: object;

  /** What evicting the scope is expected to free. */
  readonly bytes: number;

  evictable(): boolean;

  /** Saves what the scope still has to write and closes it, unless `needed` says by then that it can stay. Resolves to whether the scope is gone. */
  evict(needed: () => boolean): Promise<boolean>;

  /** The eviction has taken this long and is still going on. */
  stalled(elapsedMs: number): void;
}

export interface IdleScopeLimit {
  readonly onDidExceed: Event<void>;

  /** Whether another idle scope has to go, given the ones already on their way out. */
  exceeded(idle: number, leaving: ReadonlySet<IdleScope>): boolean;

  loaded(agent: object): void;

  becameIdle(scope: IdleScope): void;

  released(scope: IdleScope): void;
}

export class FixedIdleScopeLimit implements IdleScopeLimit {
  readonly onDidExceed = Event.None as Event<void>;

  constructor(private readonly capacity: number) {}

  exceeded(idle: number, leaving: ReadonlySet<IdleScope>): boolean {
    return idle - leaving.size > this.capacity;
  }

  loaded(): void {}

  becameIdle(): void {}

  released(): void {}
}

/** Idle scopes in the order of their last use. Evicts the ones unused for longest while the limit is exceeded. */
export class IdleScopePool extends Disposable {
  private readonly idle = new Set<IdleScope>();
  private readonly evicting = new Set<IdleScope>();
  private readonly leaving = new Set<IdleScope>();
  private readonly skipped = new Set<IdleScope>();
  private next: NodeJS.Immediate | undefined;

  constructor(
    private readonly limit: IdleScopeLimit,
    private readonly stallMs: number,
  ) {
    super();
    this._register(this.limit.onDidExceed(() => {
      this.wake();
    }));
  }

  get size(): number {
    return this.idle.size;
  }

  loaded(agent: object): void {
    this.limit.loaded(agent);
  }

  add(scope: IdleScope): void {
    this.idle.delete(scope);
    this.idle.add(scope);
    this.limit.becameIdle(scope);
    this.wake();
  }

  delete(scope: IdleScope): void {
    this.idle.delete(scope);
    this.leaving.delete(scope);
    this.skipped.delete(scope);
  }

  closed(scope: IdleScope): void {
    if (!this.idle.has(scope)) return;
    this.delete(scope);
    this.limit.released(scope);
  }

  override dispose(): void {
    if (this.next !== undefined) clearImmediate(this.next);
    this.idle.clear();
    super.dispose();
  }

  private wake(): void {
    this.skipped.clear();
    this.schedule();
  }

  // One eviction starts per turn of the event loop, so a burst of finished agents never blocks requests while it is cleaned up.
  private schedule(): void {
    if (this.next !== undefined || this.idle.size === 0) return;
    this.next = setImmediate(() => {
      this.next = undefined;
      const scope = this.pick();
      if (scope === undefined) return;
      this.start(scope);
      this.schedule();
    });
  }

  private pick(): IdleScope | undefined {
    if (!this.limit.exceeded(this.idle.size, this.leaving)) return undefined;
    for (const scope of this.idle) {
      if (this.evicting.has(scope) || this.skipped.has(scope)) continue;
      if (scope.evictable()) return scope;
      this.skipped.add(scope);
    }
    return undefined;
  }

  // Evictions do not wait for each other. One that stalls stops counting as about to leave, so another scope goes in its place.
  private start(scope: IdleScope): void {
    const startedAt = Date.now();
    this.evicting.add(scope);
    this.leaving.add(scope);
    const stall = setTimeout(() => {
      this.leaving.delete(scope);
      scope.stalled(Date.now() - startedAt);
      this.schedule();
    }, this.stallMs);
    stall.unref?.();
    const settle = (gone: boolean): void => {
      clearTimeout(stall);
      this.evicting.delete(scope);
      this.leaving.delete(scope);
      if (gone) this.closed(scope);
      else this.skipped.add(scope);
      this.schedule();
    };
    const needed = (): boolean => this.leaving.has(scope) || this.limit.exceeded(this.idle.size, this.leaving);
    scope.evict(needed).then(settle, (error: unknown) => {
      onUnexpectedError(error);
      settle(false);
    });
  }
}
