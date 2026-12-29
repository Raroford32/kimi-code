/* oxlint-disable typescript-eslint/no-unsafe-declaration-merging -- Event2 class+payload-interface declaration merging is the sanctioned event-declaration idiom. */
import * as fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';

import { Disposable, type IDisposable } from '#/_base/di/lifecycle';
import {
  resetUnexpectedErrorHandler,
  setUnexpectedErrorHandler,
} from '#/_base/errors/unexpectedError';
import { makeAgentScopeContext, type IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { AgentEvent2, Event2, type Event2Class } from '#/app/event/event2';
import type { EventFilter, IEventBus, ISessionEventBus } from '#/app/event/eventBus';
import { AgentEventBusView, EventBusService } from '#/app/event/eventBusService';

import { LinearEventBus } from './linearEventBus';

const AGENT_IDS = ['a', 'b'] as const;
const STAGES = ['begin', 'chunk', 'end'] as const;
type Stage = (typeof STAGES)[number];

interface Payload {
  readonly serial: number;
  readonly agentId?: string;
  readonly stage?: Stage;
}

class AgentStep extends AgentEvent2<Payload & { readonly agentId: string }> {
  static override readonly type = 'parity.agent.step';
  static override readonly subtypeOf = ({ stage }: AgentStep): string => stage ?? '';
}
interface AgentStep extends Payload {
  readonly agentId: string;
}

class AgentNote extends AgentEvent2<Payload & { readonly agentId: string }> {
  static override readonly type = 'parity.agent.note';
}
interface AgentNote extends Payload {
  readonly agentId: string;
}

class SessionStep extends Event2<Payload> {
  static override readonly type = 'parity.session.step';
  static override readonly subtypeOf = ({ stage }: SessionStep): string => stage ?? '';
}
interface SessionStep extends Payload {}

const EVENTS = { AgentStep, AgentNote, SessionStep } as const;
type EventName = keyof typeof EVENTS;

type Audience =
  | { readonly on: 'session' }
  | { readonly on: 'agentId'; readonly agentId: string }
  | { readonly on: 'view' | 'subscribeAgent' | 'onAgent'; readonly scope: number };

type Step =
  | {
      readonly do: 'listen';
      readonly audience: Audience;
      readonly event: EventName | '*';
      readonly stages?: readonly Stage[];
      readonly reactions: readonly Step[];
    }
  | { readonly do: 'unlisten'; readonly nth: number }
  | { readonly do: 'publish'; readonly event: EventName; readonly stage: Stage; readonly agentId: string; readonly named: boolean }
  | {
      readonly do: 'publishAs';
      readonly event: EventName;
      readonly stage: Stage;
      readonly agentId?: string;
      readonly scope?: number;
    }
  | { readonly do: 'publishAgain'; readonly scope?: number }
  | { readonly do: 'activate' | 'close'; readonly scope: number }
  | { readonly do: 'disposeBus' }
  | { readonly do: 'throw' };

interface BusUnderTest {
  readonly bus: ISessionEventBus & Pick<EventBusService, 'listenerCounts' | 'dispose'>;
  view(scope: IAgentScopeContext): IEventBus;
  listen(bus: IEventBus, event: Event2Class, filter: EventFilter, handler: (event: Event2<Payload>) => void): IDisposable;
}

function indexed(): BusUnderTest {
  const bus = new EventBusService();
  return {
    bus,
    view: (scope) => new AgentEventBusView(bus, scope),
    listen: (target, event, filter, handler) => target.subscribe(event, handler, filter),
  };
}

function linear(): BusUnderTest {
  const bus = new LinearEventBus();
  return {
    bus,
    view: ({ agentContext }) => bus.view(agentContext),
    listen: (target, event, { agentId, subtypes }, handler) =>
      target.subscribe(event, (value: Event2<Payload>) => {
        const subtype = event.subtypeOf?.(value as never);
        if (subtypes !== undefined && subtype !== undefined && !subtypes.includes(subtype)) return;
        const carried = (value as Event2<Payload> & Payload).agentId;
        if (agentId !== undefined && carried !== agentId && bus.sourceOf(value)?.agentId !== agentId) return;
        handler(value);
      }),
  };
}

const SCOPES: readonly IAgentScopeContext[] = [1, 2].flatMap((generation) =>
  AGENT_IDS.map((agentId) => makeAgentScopeContext({ agentId, agentScope: `agents/${agentId}`, generation })),
);

function play(make: () => BusUnderTest, script: readonly Step[]): readonly unknown[] {
  const { bus, view, listen } = make();
  const views = SCOPES.map(view);
  const subscriptions: IDisposable[] = [];
  const transcript: unknown[] = [];
  let serial = 0;
  let latest: Event2<Payload> | undefined;
  let delivering = 0;

  const name = (scope: { readonly agentId: string; readonly generation: number } | undefined): string | undefined =>
    scope === undefined ? undefined : `${scope.agentId}:${String(scope.generation)}`;

  const publish = (event: EventName, payload: Omit<Payload, 'serial'>, scope: IAgentScopeContext | undefined): void => {
    serial += 1;
    latest = new EVENTS[event]({ ...payload, serial, agentId: payload.agentId as string }, 0);
    bus.publish(latest, scope?.agentContext);
  };

  const run = (step: Step): void => {
    switch (step.do) {
      case 'listen': {
        const id = subscriptions.length;
        const reactions = [...step.reactions];
        const handler = (event: Event2<Payload>): void => {
          const { serial: heard } = event as Event2<Payload> & Payload;
          transcript.push({ listener: id, heard, source: name(bus.sourceOf(event)) });
          const reaction = reactions.shift();
          if (reaction === undefined) return;
          delivering += 1;
          try {
            run(reaction);
          } finally {
            delivering -= 1;
          }
        };
        const subscription = subscribe(step, handler);
        subscriptions.push(subscription);
        transcript.push({ listener: id, registered: subscription !== Disposable.None });
        return;
      }
      case 'unlisten':
        if (subscriptions.length > 0) subscriptions[step.nth % subscriptions.length]!.dispose();
        return;
      case 'publish': {
        const { agentId, stage, named } = step;
        const live = SCOPES.find((scope) => scope.agentId === agentId && bus.isAgentActive(scope.agentContext));
        publish(step.event, { agentId: named || EVENTS[step.event].agentDomain ? agentId : undefined, stage }, live);
        return;
      }
      case 'publishAs': {
        const { agentId, stage, scope } = step;
        publish(step.event, { agentId, stage }, scope === undefined ? undefined : SCOPES[scope]);
        return;
      }
      case 'publishAgain':
        if (latest === undefined || delivering > 0) return;
        bus.publish(latest, step.scope === undefined ? undefined : SCOPES[step.scope]!.agentContext);
        return;
      case 'activate':
        bus.activateAgent(SCOPES[step.scope]!.agentContext);
        return;
      case 'close':
        bus.deactivateAgent(SCOPES[step.scope]!.agentContext);
        return;
      case 'disposeBus':
        bus.dispose();
        return;
      case 'throw':
        throw new Error('listener failed');
      default: {
        const unreachable: never = step;
        throw new Error(`unknown step ${JSON.stringify(unreachable)}`);
      }
    }
  };

  const subscribe = (step: Extract<Step, { do: 'listen' }>, handler: (event: Event2<Payload>) => void): IDisposable => {
    const { audience, stages } = step;
    const cls = step.event === '*' ? undefined : (EVENTS[step.event] as Event2Class);
    switch (audience.on) {
      case 'session':
        return cls === undefined ? bus.subscribe(handler) : listen(bus, cls, { subtypes: stages }, handler);
      case 'agentId':
        return cls === undefined
          ? bus.subscribe(handler)
          : listen(bus, cls, { agentId: audience.agentId, subtypes: stages }, handler);
      case 'view': {
        const own = views[audience.scope]!;
        return cls === undefined ? own.subscribe(handler) : listen(own, cls, { subtypes: stages }, handler);
      }
      case 'subscribeAgent': {
        const { agentContext } = SCOPES[audience.scope]!;
        return cls === undefined
          ? bus.subscribeAgent(agentContext, handler)
          : bus.subscribeAgent(agentContext, cls.type, handler);
      }
      case 'onAgent':
        return bus.onAgent(SCOPES[audience.scope]!.agentContext, (cls ?? AgentStep).type, handler);
      default: {
        const unreachable: never = audience;
        throw new Error(`unknown audience ${JSON.stringify(unreachable)}`);
      }
    }
  };

  setUnexpectedErrorHandler((error) => transcript.push({ reported: (error as Error).message }));
  for (const step of script) {
    try {
      run(step);
    } catch (error) {
      transcript.push({ threw: (error as Error).message });
    }
    transcript.push({ after: step.do, ...bus.listenerCounts(), active: SCOPES.map((scope) => bus.isAgentActive(scope.agentContext)) });
  }
  return transcript;
}

const scopes = fc.oneof(
  { weight: 3, arbitrary: fc.nat({ max: AGENT_IDS.length - 1 }) },
  { weight: 2, arbitrary: fc.nat({ max: SCOPES.length - 1 }) },
);
const agentIds = fc.constantFrom(...AGENT_IDS);
const stages = fc.constantFrom(...STAGES);
const eventNames = fc.constantFrom<EventName>('AgentStep', 'AgentStep', 'AgentNote', 'SessionStep');

const audiences: fc.Arbitrary<Audience> = fc.oneof(
  { weight: 3, arbitrary: fc.constant<Audience>({ on: 'session' }) },
  { weight: 1, arbitrary: fc.record({ on: fc.constant('agentId' as const), agentId: agentIds }) },
  { weight: 5, arbitrary: fc.record({ on: fc.constant('view' as const), scope: scopes }) },
  { weight: 2, arbitrary: fc.record({ on: fc.constantFrom('subscribeAgent' as const, 'onAgent' as const), scope: scopes }) },
);

const { step: steps, listen: listens } = fc.letrec<{ step: Step; listen: Step; reactions: Step[] }>((tie) => ({
  reactions: fc.array(tie('step'), { maxLength: 2, depthIdentifier: 'reaction' }),
  listen: fc.record(
    {
      do: fc.constant('listen' as const),
      audience: audiences,
      event: fc.oneof({ weight: 6, arbitrary: eventNames }, { weight: 1, arbitrary: fc.constant('*' as const) }),
      stages: fc.uniqueArray(stages, { minLength: 1 }),
      reactions: tie('reactions'),
    },
    { requiredKeys: ['do', 'audience', 'event', 'reactions'] },
  ),
  step: fc.oneof(
    { depthIdentifier: 'reaction', maxDepth: 4 },
    { weight: 1, arbitrary: fc.constant<Step>({ do: 'throw' }) },
    {
      weight: 9,
      arbitrary: fc.record({
        do: fc.constant('publish' as const),
        event: eventNames,
        stage: stages,
        agentId: agentIds,
        named: fc.boolean(),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record(
        { do: fc.constant('publishAs' as const), event: eventNames, stage: stages, agentId: agentIds, scope: scopes },
        { requiredKeys: ['do', 'event', 'stage'] },
      ),
    },
    {
      weight: 1,
      arbitrary: fc.record({ do: fc.constant('publishAgain' as const), scope: scopes }, { requiredKeys: ['do'] }),
    },
    { weight: 4, arbitrary: tie('listen') },
    { weight: 3, arbitrary: fc.record({ do: fc.constant('unlisten' as const), nth: fc.nat({ max: 20 }) }) },
    { weight: 2, arbitrary: fc.record({ do: fc.constant('activate' as const), scope: scopes }) },
    { weight: 1, arbitrary: fc.record({ do: fc.constant('close' as const), scope: scopes }) },
  ),
}));

const scripts = fc
  .record({
    listens: fc.array(listens, { minLength: 2, maxLength: 12, size: 'max' }),
    body: fc.array(steps, { minLength: 5, maxLength: 40, size: 'max' }),
    afterDispose: fc.option(fc.array(steps, { maxLength: 6 }), { freq: 4, nil: undefined }),
  })
  .map((script): readonly Step[] => [
    ...AGENT_IDS.map((_, scope): Step => ({ do: 'activate', scope })),
    ...script.listens,
    ...script.body,
    ...(script.afterDispose === undefined ? [] : [{ do: 'disposeBus' } as const, ...script.afterDispose]),
  ]);

afterEach(() => {
  resetUnexpectedErrorHandler();
});

describe('delivery of the indexed event bus against one list per event type', () => {
  it('gives every listener the same events in the same order through any mix of subscribe, unsubscribe, publish, replace and close', () => {
    fc.assert(
      fc.property(scripts, (script) => {
        expect(play(indexed, script)).toEqual(play(linear, script));
      }),
      { numRuns: 1_500 },
    );
  });
});
