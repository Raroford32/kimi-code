import { Disposable, type IDisposable } from '#/_base/di/lifecycle';
import { safelyCallListener } from '#/_base/errors/unexpectedError';
import type { AgentContext } from '#/agent/agentContext/agentContext';
import type { AgentDomainTrait, Event2, Event2Class } from '#/app/event/event2';
import type { IEventBus, ISessionEventBus } from '#/app/event/eventBus';

type Handler = (event: Event2<any>) => void;

/** Copies its listeners for every event, as the engine's emitter did. */
class CopyingEmitter implements IDisposable {
  private readonly listeners = new Set<{ readonly handler: Handler }>();
  private disposed = false;

  get listenerCount(): number {
    return this.listeners.size;
  }

  event(handler: Handler): IDisposable {
    if (this.disposed) return Disposable.None;
    const entry = { handler };
    this.listeners.add(entry);
    return { dispose: () => { this.listeners.delete(entry); } };
  }

  fire(event: Event2<any>): void {
    for (const { handler } of Array.from(this.listeners)) safelyCallListener(() => { handler(event); });
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }
}

/**
 * The event bus as it was before listeners were indexed by agent and subtype: one list per event type, where every
 * listener of every agent is visited and decides for itself. It is the reference for what the indexed bus must deliver.
 */
export class LinearEventBus extends Disposable implements ISessionEventBus {
  declare readonly _serviceBrand: undefined;

  private readonly allEmitter = this._register(new CopyingEmitter());
  private readonly perType = new Map<string, CopyingEmitter>();
  private readonly perAgent = new Map<string, CopyingEmitter>();
  private readonly agents = new Map<string, AgentContext>();
  private readonly sources = new WeakMap<Event2<any>, AgentContext>();
  private disposedBus = false;

  activateAgent(agent: AgentContext): void {
    const previous = this.agents.get(agent.agentId);
    if (previous !== undefined && previous !== agent) this.dropChannel(agent.agentId);
    this.agents.set(agent.agentId, agent);
  }

  deactivateAgent(agent: AgentContext): void {
    if (this.agents.get(agent.agentId) !== agent) return;
    this.agents.delete(agent.agentId);
    this.dropChannel(agent.agentId);
  }

  private dropChannel(agentId: string): void {
    const channel = this.perAgent.get(agentId);
    this.perAgent.delete(agentId);
    channel?.dispose();
  }

  isAgentActive(agent: AgentContext): boolean {
    return this.agents.get(agent.agentId) === agent;
  }

  publish(event: Event2<any>, agent?: AgentContext): void {
    const cls = event.constructor as Event2Class;
    if (cls.agentDomain) {
      if (
        agent === undefined ||
        this.agents.get(agent.agentId) !== agent ||
        (event as Event2<any> & AgentDomainTrait).agentId !== agent.agentId
      ) {
        throw new Error(`Agent event '${event.type}' has no active lifecycle context`);
      }
    }
    if (agent !== undefined) this.sources.set(event, agent);
    this.allEmitter.fire(event);
    const channel =
      agent === undefined || !this.isAgentActive(agent)
        ? undefined
        : this.perAgent.get(agent.agentId);
    channel?.fire(event);
    this.perType.get(event.type)?.fire(event);
  }

  sourceOf(event: Event2<any>): AgentContext | undefined {
    return this.sources.get(event);
  }

  override dispose(): void {
    this.disposedBus = true;
    for (const channel of this.perAgent.values()) channel.dispose();
    this.perAgent.clear();
    super.dispose();
  }

  subscribeAgent(agent: AgentContext, typeOrHandler: string | Handler, handler?: Handler): IDisposable {
    if (this.disposedBus) return Disposable.None;
    if (!this.isAgentActive(agent)) {
      throw new Error(
        `Agent ${agent.agentId}:${String(agent.generation)} is not the active lifecycle context`,
      );
    }
    if (typeof typeOrHandler === 'function') {
      let channel = this.perAgent.get(agent.agentId);
      if (channel === undefined) {
        channel = new CopyingEmitter();
        this.perAgent.set(agent.agentId, channel);
      }
      return channel.event(typeOrHandler);
    }
    return this.subscribe(typeOrHandler, (event) => {
      if (this.concerns(agent, event)) handler!(event);
    });
  }

  onAgent(agent: AgentContext, typeOrClass: string | Event2Class<any, any>, handler: (event: any) => void): IDisposable {
    if (this.agents.get(agent.agentId) !== agent) {
      throw new Error(
        `Agent ${agent.agentId}:${String(agent.generation)} is not the active lifecycle context`,
      );
    }
    const type = typeof typeOrClass === 'string' ? typeOrClass : typeOrClass.type;
    return this.subscribe(type, (event) => {
      if (
        this.agents.get(agent.agentId) === agent &&
        (event as Event2<any> & AgentDomainTrait).agentId === agent.agentId
      ) {
        handler(event);
      }
    });
  }

  listenerCounts(): { all: number; perType: Record<string, number>; perAgent: Record<string, number> } {
    const count = ([key, emitter]: [string, CopyingEmitter]): [string, number] => [key, emitter.listenerCount];
    return {
      all: this.allEmitter.listenerCount,
      perType: Object.fromEntries([...this.perType].map(count)),
      perAgent: Object.fromEntries([...this.perAgent].map(count)),
    };
  }

  subscribe(typeOrHandler: string | Event2Class<any, any> | Handler, handler?: (event: any) => void): IDisposable {
    if (typeof typeOrHandler === 'function' && !('type' in typeOrHandler)) {
      return this.allEmitter.event(typeOrHandler as Handler);
    }
    const type = typeof typeOrHandler === 'string' ? typeOrHandler : typeOrHandler.type;
    let emitter = this.perType.get(type);
    if (emitter === undefined) {
      emitter = this._register(new CopyingEmitter());
      this.perType.set(type, emitter);
    }
    return emitter.event(handler!);
  }

  view(agent: AgentContext): IEventBus {
    return {
      _serviceBrand: undefined,
      publish: (event) => { this.publish(event, agent); },
      subscribe: (typeOrHandler: string | Event2Class<any, any> | Handler, handler?: Handler): IDisposable => {
        if (typeof typeOrHandler === 'function' && !('type' in typeOrHandler)) {
          return this.subscribeAgent(agent, typeOrHandler as Handler);
        }
        const type = typeof typeOrHandler === 'string' ? typeOrHandler : typeOrHandler.type;
        return this.subscribe(type, (event: Event2<any>) => {
          if (this.concerns(agent, event)) handler!(event);
        });
      },
    };
  }

  private concerns(agent: AgentContext, event: Event2<any>): boolean {
    if ((event.constructor as Event2Class).agentDomain) {
      return this.isAgentActive(agent) && (event as Event2<any> & AgentDomainTrait).agentId === agent.agentId;
    }
    return this.sourceOf(event) === agent;
  }
}
