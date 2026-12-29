import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import { Disposable, toDisposable, type IDisposable } from '#/_base/di/lifecycle';
import type { IAgentScopeHandle } from '#/_base/di/scope';
import { ISessionEventBus } from '#/app/event/eventBus';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import { IAgentFullCompactionService } from '#/features/compaction/fullCompaction';
import { SubagentSuspended } from '#/features/swarm/session/sessionSwarmService';
import { IAgentLifecycleService, MAIN_AGENT_ID } from '#/session/agentLifecycle/agentLifecycle';
import { ILogService } from '#/_base/log/log';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { IWireService } from '#/wire/wire';

import { SubagentCancelled, SubagentCompleted, SubagentFailed, SubagentStarted } from './mirrorAgentRun';
import {
  ISessionSubagentScopeCacheService,
  resolveSubagentScopeCacheSize,
  resolveSubagentScopeEvictTimeoutMs,
} from './subagentScopeCache';
import { idleScopeBytes, ISubagentScopeBudget } from './subagentScopeCacheBudget';
import { FixedIdleScopeLimit, IdleScopePool, type IdleScope } from './subagentScopeCachePool';

// Long enough for a request to use the agent it looked up. Loading a 20 MB journal and reading a page of it takes 250 ms.
const LOOKUP_HOLD_MS = 10_000;

interface IdleSubagentScope extends IdleScope {
  readonly agentId: string;
  readonly agent: IAgentScopeHandle;
}

export class SessionSubagentScopeCacheService
  extends Disposable
  implements ISessionSubagentScopeCacheService
{
  declare readonly _serviceBrand: undefined;

  private readonly pool: IdleScopePool | undefined;
  private readonly idle = new Map<string, IdleSubagentScope>();
  private readonly running = new Set<string>();
  private readonly holds = new Map<string, number>();
  private readonly lookups = new Map<string, NodeJS.Timeout>();

  constructor(
    @IAgentLifecycleService private readonly agentLifecycle: IAgentLifecycleService,
    @ISessionEventBus bus: ISessionEventBus,
    @ILogService private readonly log: ILogService,
    @ISubagentScopeBudget budget: ISubagentScopeBudget,
  ) {
    super();
    const capacity = resolveSubagentScopeCacheSize();
    if (capacity === 0) return;
    this.pool = capacity === undefined
      ? budget.pool
      : this._register(new IdleScopePool(new FixedIdleScopeLimit(capacity), resolveSubagentScopeEvictTimeoutMs()));
    const finished = ({ subagentId }: { readonly subagentId: string }): void => {
      this.running.delete(subagentId);
      this.retire(subagentId);
    };
    const started = ({ subagentId }: { readonly subagentId: string }): void => {
      this.running.add(subagentId);
      this.revive(subagentId);
    };
    this._register(bus.subscribe(SubagentCompleted, finished));
    this._register(bus.subscribe(SubagentFailed, finished));
    this._register(bus.subscribe(SubagentCancelled, finished));
    this._register(bus.subscribe(SubagentStarted, started));
    this._register(bus.subscribe(SubagentSuspended, started));
    this._register(
      this.agentLifecycle.onDidCreate((agent) => {
        this.revive(agent.agentId);
        const handle = this.agentLifecycle.handleOf(agent.agentId);
        if (handle !== undefined) this.pool?.loaded(handle);
      }),
    );
    this._register(
      this.agentLifecycle.onDidClose((agent) => {
        this.running.delete(agent.agentId);
        const scope = this.idle.get(agent.agentId);
        if (scope === undefined) return;
        this.idle.delete(agent.agentId);
        this.pool?.closed(scope);
      }),
    );
    this._register(
      toDisposable(() => {
        for (const timer of this.lookups.values()) clearTimeout(timer);
        for (const scope of this.idle.values()) this.pool?.delete(scope);
        this.idle.clear();
      }),
    );
  }

  hold(agentId: string): IDisposable {
    this.holds.set(agentId, (this.holds.get(agentId) ?? 0) + 1);
    const held = this.idle.get(agentId);
    if (held !== undefined) this.pool?.delete(held);
    return toDisposable(() => {
      const others = this.holds.get(agentId)! - 1;
      if (others > 0) {
        this.holds.set(agentId, others);
        return;
      }
      this.holds.delete(agentId);
      const scope = this.idle.get(agentId);
      if (scope !== undefined) this.pool?.add(scope);
    });
  }

  lookedUp(agentId: string): void {
    if (this.pool === undefined) return;
    const pending = this.lookups.get(agentId);
    if (pending !== undefined) {
      pending.refresh();
      return;
    }
    const hold = this.hold(agentId);
    const timer = setTimeout(() => {
      this.lookups.delete(agentId);
      hold.dispose();
    }, LOOKUP_HOLD_MS);
    timer.unref?.();
    this.lookups.set(agentId, timer);
  }

  restored(agentId: string): void {
    this.lookedUp(agentId);
    if (agentId !== MAIN_AGENT_ID && !this.running.has(agentId)) this.retire(agentId);
  }

  private retire(agentId: string): void {
    this.revive(agentId);
    const handle = this.agentLifecycle.handleOf(agentId);
    if (handle === undefined) return;
    const scope: IdleSubagentScope = {
      agentId,
      agent: handle,
      bytes: idleScopeBytes(handle.accessor.get(IWireService)?.journalBytes?.() ?? 0),
      evictable: () => this.evictable(scope),
      evict: (needed) => this.evict(scope, needed),
      stalled: (durationMs) => {
        this.log.warn('subagent scope eviction timed out; moving on to the next eviction', { agentId, durationMs });
      },
    };
    this.idle.set(agentId, scope);
    if (!this.holds.has(agentId)) this.pool?.add(scope);
  }

  private revive(agentId: string): void {
    const scope = this.idle.get(agentId);
    if (scope === undefined) return;
    this.idle.delete(agentId);
    this.pool?.delete(scope);
  }

  private evictable(scope: IdleSubagentScope): boolean {
    const { agentId, agent: handle } = scope;
    if (this.idle.get(agentId) !== scope || this.holds.has(agentId)) return false;
    if (this.agentLifecycle.handleOf(agentId) !== handle) return false;
    if (!isBusy(handle)) return true;
    this.log.debug('subagent scope eviction deferred; agent still busy', { agentId });
    return false;
  }

  private async evict(scope: IdleSubagentScope, needed: () => boolean): Promise<boolean> {
    const { agentId, agent: handle } = scope;
    const startedAt = Date.now();
    try {
      await handle.accessor.get(IEventDispatcher).flush();
    } catch (error) {
      this.log.warn('subagent scope eviction skipped; wire flush failed', { agentId, error });
      return false;
    }
    // Whoever is taking this agent into use right now does so without giving up the event loop, so by the next turn it holds the agent or runs in it.
    await yieldToEventLoop();
    if (!needed() || !this.evictable(scope)) return false;
    const unsaved = handle.accessor.get(IWireService)?.unsavedRecords?.() ?? 0;
    if (unsaved > 0) {
      this.log.warn('subagent scope eviction skipped; records are not saved yet', { agentId, unsaved });
      return false;
    }
    const context = this.agentLifecycle.get(agentId);
    if (context === undefined) return false;
    try {
      await this.agentLifecycle.remove(context);
    } catch (error) {
      this.log.warn('subagent scope eviction failed', { agentId, durationMs: Date.now() - startedAt, error });
      return this.idle.get(agentId) !== scope;
    }
    this.log.debug('subagent scope evicted', { agentId, durationMs: Date.now() - startedAt });
    return true;
  }
}

function isBusy(handle: IAgentScopeHandle): boolean {
  const snapshot = handle.accessor.get(IAgentLoopService).snapshot();
  if (snapshot.state === 'running' || snapshot.hasPendingRequests) return true;
  if (handle.accessor.get(IAgentFullCompactionService)?.busy === true) return true;
  return handle.accessor.get(IAgentToolExecutorService).handlers().some((handler) => {
    const status = handler.snapshot().status;
    return status === 'running' || status === 'stopping';
  });
}
