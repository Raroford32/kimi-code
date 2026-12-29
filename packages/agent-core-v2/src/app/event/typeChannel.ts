import { Disposable, type IDisposable } from '#/_base/di/lifecycle';
import { safelyCallListener } from '#/_base/errors/unexpectedError';
import { EventSubscription } from '#/_base/event';

import type { AgentDomainTrait, Event2, Event2Class } from './event2';
import type { EventFilter } from './eventBus';

type EventHandler = (event: Event2<unknown>) => void;

interface Listener {
  readonly order: number;
  readonly handler: EventHandler;
  readonly subtypes: readonly string[] | undefined;
}

const NO_LISTENERS: readonly Listener[] = [];

class ListenerList {
  private readonly listeners = new Set<Listener>();
  private readonly selections = new Map<string | undefined, readonly Listener[]>();

  get size(): number {
    return this.listeners.size;
  }

  add(listener: Listener): void {
    this.listeners.add(listener);
    this.selections.clear();
  }

  delete(listener: Listener): void {
    this.listeners.delete(listener);
    this.selections.clear();
  }

  clear(): void {
    this.listeners.clear();
    this.selections.clear();
  }

  /** In registration order. A change drops the arrays instead of editing them, so a running delivery can keep iterating its own. */
  select(subtype: string | undefined): readonly Listener[] {
    let selection = this.selections.get(subtype);
    if (selection === undefined) {
      selection = Array.from(this.listeners).filter(
        ({ subtypes }) => subtypes === undefined || subtype === undefined || subtypes.includes(subtype),
      );
      this.selections.set(subtype, selection);
    }
    return selection;
  }
}

/** The listeners of one event type. An event reaches the unfiltered ones and those of its own agent, in the order they were registered. */
export class TypeChannel implements IDisposable {
  private readonly shared = new ListenerList();
  private readonly byAgent = new Map<string, ListenerList>();
  private nextOrder = 0;
  private count = 0;
  private disposed = false;

  constructor(private readonly type: string) {}

  get listenerCount(): number {
    return this.count;
  }

  subscribe(handler: EventHandler, filter: EventFilter = {}): IDisposable {
    if (this.disposed) return Disposable.None;
    const { agentId, subtypes } = filter;
    const list = agentId === undefined ? this.shared : this.listOf(agentId);
    const listener: Listener = { order: this.nextOrder++, handler, subtypes };
    list.add(listener);
    this.count += 1;
    return new EventSubscription(this.type, () => {
      if (this.disposed) return;
      list.delete(listener);
      this.count -= 1;
      if (agentId !== undefined && list.size === 0) this.byAgent.delete(agentId);
    });
  }

  fire(event: Event2<unknown>, sourceAgentId: string | undefined): void {
    if (this.count === 0) return;
    const subtype = (event.constructor as Event2Class).subtypeOf?.(event as never);
    const shared = this.shared.select(subtype);
    const own = this.selectOwn(event, sourceAgentId, subtype);
    let s = 0;
    let o = 0;
    while (s < shared.length || o < own.length) {
      const takeShared = o === own.length || (s < shared.length && shared[s]!.order < own[o]!.order);
      const { handler } = takeShared ? shared[s++]! : own[o++]!;
      safelyCallListener(() => {
        handler(event);
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.count = 0;
    this.shared.clear();
    this.byAgent.clear();
  }

  private listOf(agentId: string): ListenerList {
    let list = this.byAgent.get(agentId);
    if (list === undefined) {
      list = new ListenerList();
      this.byAgent.set(agentId, list);
    }
    return list;
  }

  private selectOwn(
    event: Event2<unknown>,
    sourceAgentId: string | undefined,
    subtype: string | undefined,
  ): readonly Listener[] {
    const { agentId } = event as Partial<AgentDomainTrait>;
    const bySource = this.selectAgent(sourceAgentId, subtype);
    if (agentId === sourceAgentId) return bySource;
    const byPayload = this.selectAgent(agentId, subtype);
    if (byPayload.length === 0) return bySource;
    if (bySource.length === 0) return byPayload;
    return [...bySource, ...byPayload].toSorted((a, b) => a.order - b.order);
  }

  private selectAgent(agentId: string | undefined, subtype: string | undefined): readonly Listener[] {
    if (agentId === undefined) return NO_LISTENERS;
    return this.byAgent.get(agentId)?.select(subtype) ?? NO_LISTENERS;
  }
}
