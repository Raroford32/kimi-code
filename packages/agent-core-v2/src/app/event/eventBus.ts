import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import { type IDisposable } from '#/_base/di/lifecycle';
import type { AgentContext } from '#/agent/agentContext/agentContext';

import type { AgentDomainTrait, Event2, Event2Class } from './event2';

/** Names the only events a typed listener needs, so the bus does not visit it for the others. */
export interface EventFilter {
  /** Events that this agent published or that carry its id. */
  readonly agentId?: string;
  /** Events whose class reports one of these through `subtypeOf`. A class without subtypes is not narrowed. */
  readonly subtypes?: readonly string[];
}

export interface IEventBus {
  readonly _serviceBrand: undefined;

  publish(event: Event2<any>, agent?: AgentContext): void;
  subscribe(handler: (event: Event2<any>) => void): IDisposable;
  subscribe<P, E extends Event2<P>>(
    cls: Event2Class<P, E>,
    handler: (event: E) => void,
    filter?: EventFilter,
  ): IDisposable;
  subscribe(type: string, handler: (event: Event2<any>) => void, filter?: EventFilter): IDisposable;
}

export const IEventBus: ServiceIdentifier<IEventBus> = createDecorator<IEventBus>('eventBus');

export interface ISessionEventBus extends IEventBus {
  activateAgent(agent: AgentContext): void;
  deactivateAgent(agent: AgentContext): void;
  isAgentActive(agent: AgentContext): boolean;
  sourceOf(event: Event2<any>): AgentContext | undefined;
  subscribeAgent(agent: AgentContext, handler: (event: Event2<any>) => void): IDisposable;
  subscribeAgent(
    agent: AgentContext,
    type: string,
    handler: (event: Event2<any>) => void,
  ): IDisposable;
  onAgent<P extends AgentDomainTrait, E extends Event2<P>>(
    agent: AgentContext,
    cls: Event2Class<P, E>,
    handler: (event: E) => void,
  ): IDisposable;
  onAgent(
    agent: AgentContext,
    type: string,
    handler: (event: Event2<any> & AgentDomainTrait) => void,
  ): IDisposable;
}

export const ISessionEventBus: ServiceIdentifier<ISessionEventBus> =
  createDecorator<ISessionEventBus>('sessionEventBus');
