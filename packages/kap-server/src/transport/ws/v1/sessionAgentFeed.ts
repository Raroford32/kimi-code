import {
  CoreLoopEvent,
  IAgentLoopService,
  IAgentTodoService,
  IEventBus,
  MAIN_AGENT_ID,
  type IAgentLifecycleService,
  type IAgentScopeHandle,
  type IDisposable,
} from '@moonshot-ai/agent-core-v2';
import { Event } from '@moonshot-ai/agent-core-v2/_base/event';

import type {
  AgentEventMessage,
  AgentFeedMessage,
  AgentState,
  ContextEventMessage,
  ContextState,
  GoalEventMessage,
  GoalState,
  QueueEventMessage,
  TodoEventMessage,
} from '../../../protocol/ws-agent';
import {
  optionalService,
  readAgentState,
  readContextState,
  readGoalState,
  readQueueItems,
  readTodoItems,
} from './agentState';

export const AGENT_STATE_INTERVAL_MS = 250;

const STATE_EVENT_TYPES = [
  'compaction.started',
  'compaction.completed',
  'compaction.cancelled',
  'compaction.blocked',
  'compaction.schedule_changed',
  'agent.status.updated',
] as const;

export type AgentFeedSend = (agentId: string, message: AgentFeedMessage) => void;

export interface AgentFeedLogger {
  warn(obj: unknown, msg: string): void;
}

export class SessionAgentFeed implements IDisposable {
  private readonly watches = new Map<string, AgentWatch>();
  private readonly lifecycleWatches: readonly IDisposable[];

  constructor(
    private readonly sessionId: string,
    private readonly agents: IAgentLifecycleService,
    private readonly send: AgentFeedSend,
    private readonly isSubscribed: (agentId: string) => boolean,
    onDidPolicyChange: Event<void> = Event.None as Event<void>,
    private readonly intervalMs = AGENT_STATE_INTERVAL_MS,
    private readonly logger?: AgentFeedLogger,
    private readonly isRegistered: (agentId: string) => boolean = () => false,
  ) {
    this.lifecycleWatches = [
      agents.onDidCreate((agent) => {
        if (this.isSubscribed(agent.agentId)) this.watch(agent.agentId)?.announce();
      }),
      agents.onWillClose((agent) => {
        this.watches.get(agent.agentId)?.captureBeforeClose();
      }),
      agents.onDidClose((agent) => {
        this.close(agent.agentId, agent.agentId !== MAIN_AGENT_ID && this.isRegistered(agent.agentId));
      }),
      onDidPolicyChange(() => {
        this.refresh();
      }),
    ];
  }

  refresh(): void {
    for (const watch of this.watches.values()) watch.refresh();
  }

  settle(agentId: string): void {
    this.watches.get(agentId)?.settle();
  }

  snapshot(agentId: string): AgentFeedMessage[] {
    return this.watch(agentId)?.snapshot() ?? [];
  }

  release(agentId: string): void {
    if (this.isSubscribed(agentId)) return;
    this.watches.get(agentId)?.dispose();
    this.watches.delete(agentId);
  }

  dispose(): void {
    for (const watch of this.lifecycleWatches) watch.dispose();
    for (const watch of this.watches.values()) watch.dispose();
    this.watches.clear();
  }

  private watch(agentId: string): AgentWatch | undefined {
    const existing = this.watches.get(agentId);
    if (existing !== undefined) return existing;
    const handle = this.agents.handleOf(agentId);
    if (handle === undefined) return undefined;
    const watch = new AgentWatch(this.sessionId, agentId, handle, this.send, this.intervalMs, this.logger);
    this.watches.set(agentId, watch);
    return watch;
  }

  private close(agentId: string, unloaded = false): void {
    const watch = this.watches.get(agentId);
    if (watch === undefined) return;
    this.watches.delete(agentId);
    watch.close(unloaded);
  }
}

class AgentWatch implements IDisposable {
  private flushQueued = false;
  private disposed = false;
  private changed = false;
  private contextChanged = false;
  private intervalTimer?: ReturnType<typeof setTimeout>;
  private lastState: AgentState;
  private lastAgent?: string;
  private lastGoal?: string;
  private lastTodo?: string;
  private lastQueue?: string;
  private lastContext?: string;
  private readonly canceledPromptIds = new Set<string>();
  private readonly subscriptions: IDisposable[] = [];

  constructor(
    private readonly sessionId: string,
    private readonly agentId: string,
    private readonly handle: IAgentScopeHandle,
    private readonly send: AgentFeedSend,
    private readonly intervalMs: number,
    private readonly logger?: AgentFeedLogger,
  ) {
    this.lastState = readAgentState(handle, loopRunning(handle));
    const schedule = (): void => { this.schedule(); };
    const bus = optionalService(handle, IEventBus);
    if (bus !== undefined) {
      this.subscriptions.push(
        bus.subscribe(CoreLoopEvent, ({ event }) => {
          if (event.type === 'step.started') {
            this.schedule();
          } else if (event.type === 'turn.started' || event.type === 'turn.resumed' || event.type === 'turn.ended') {
            this.schedule(true);
          } else if (event.type === 'prompt.canceled') {
            if (event.canceled) {
              this.canceledPromptIds.add(event.promptId);
              this.schedule();
            }
            if (event.startingTurnId === undefined) return;
            void optionalService(this.handle, IAgentLoopService)?.loop?.waitForIdle().then(schedule, schedule);
          }
        }),
      );
      for (const type of STATE_EVENT_TYPES) this.subscriptions.push(bus.subscribe(type, schedule));
      this.subscriptions.push(bus.subscribe('goal.updated', () => { this.schedule(true); }));
    }
    const todo = optionalService(handle, IAgentTodoService);
    if (todo !== undefined) this.subscriptions.push(todo.onDidChange(schedule));
    const loopService = optionalService(handle, IAgentLoopService);
    if (typeof loopService?.onDidChangeQueuedSteers === 'function') {
      this.subscriptions.push(loopService.onDidChangeQueuedSteers(schedule));
    }
    const loop = loopService?.loop;
    if (loop !== undefined && typeof loop.onDidChangeQueue === 'function') {
      this.subscriptions.push({ dispose: loop.onDidChangeQueue(schedule) });
    }
  }

  announce(): void {
    this.schedule(true);
  }

  refresh(): void {
    this.schedule();
  }

  settle(): void {
    this.flushState();
    this.flushContext();
  }

  snapshot(): AgentFeedMessage[] {
    const messages: AgentFeedMessage[] = [];
    this.attempt('snapshot', () => {
      const agent = this.agentMessage();
      this.lastAgent = agentKey(agent);
      messages.push(agent);
      const context = this.tryReadContext('snapshot');
      this.lastContext = contextKey(context);
      if (context !== undefined) messages.push(this.contextMessage(context));
      if (this.agentId === MAIN_AGENT_ID) {
        const goal = readGoalState(this.handle);
        this.lastGoal = goalKey(goal);
        messages.push(this.goalMessage(goal));
      }
      const todo = this.todoMessage();
      this.lastTodo = todoKey(todo);
      messages.push(todo);
      const queue = this.queueMessage();
      this.lastQueue = queueKey(queue);
      messages.push(queue);
    });
    return messages;
  }

  dispose(): void {
    this.disposed = true;
    this.canceledPromptIds.clear();
    for (const subscription of this.subscriptions) subscription.dispose();
    this.subscriptions.length = 0;
    clearTimeout(this.intervalTimer);
    this.intervalTimer = undefined;
  }

  captureBeforeClose(): void {
    if (this.disposed) return;
    this.lastState = readAgentState(this.handle, false);
  }

  close(unloaded = false): void {
    this.dispose();
    const { pending_compaction: _pendingCompaction, ...restState } = this.lastState;
    this.send(this.agentId, {
      type: 'agent',
      ...this.frameFields(),
      ...restState,
      status: unloaded ? 'idle' : 'ended',
      compacting: false,
      compacting_started_at: undefined,
    });
  }

  private schedule(atOnce = false): void {
    if (this.disposed) return;
    this.changed = true;
    this.contextChanged = true;
    if (this.flushQueued || (this.intervalTimer !== undefined && !atOnce)) return;
    this.flushQueued = true;
    queueMicrotask(() => {
      this.flushQueued = false;
      if (this.disposed) return;
      if (this.changed) this.flushState();
      this.waitInterval();
    });
  }

  private waitInterval(): void {
    if (this.intervalTimer !== undefined) return;
    this.intervalTimer = setTimeout(() => {
      this.intervalTimer = undefined;
      if (this.changed) {
        this.waitInterval();
        this.flushState();
      }
      if (this.contextChanged) this.flushContext();
    }, this.intervalMs);
    this.intervalTimer.unref?.();
  }

  private attempt(stage: 'snapshot' | 'flush', read: () => void): void {
    try {
      read();
    } catch (error) {
      this.warnReadFailure(stage, error);
    }
  }

  private tryReadContext(stage: 'snapshot' | 'flush'): ContextState | undefined {
    try {
      return readContextState(this.handle);
    } catch (error) {
      this.warnReadFailure(stage, error);
      return undefined;
    }
  }

  private warnReadFailure(stage: 'snapshot' | 'flush', error: unknown): void {
    this.logger?.warn(
      { sessionId: this.sessionId, agentId: this.agentId, stage, err: error },
      `agent state ${stage} failed`,
    );
  }

  private flushState(): void {
    this.changed = false;
    this.attempt('flush', () => { this.sendChangedState(); });
  }

  private sendChangedState(): void {
    const agent = this.agentMessage();
    const nextAgent = agentKey(agent);
    if (nextAgent !== this.lastAgent) {
      this.lastAgent = nextAgent;
      this.send(this.agentId, agent);
    }

    if (this.agentId === MAIN_AGENT_ID) {
      const goal = readGoalState(this.handle);
      const nextGoal = goalKey(goal);
      if (nextGoal !== this.lastGoal) {
        this.lastGoal = nextGoal;
        this.send(this.agentId, this.goalMessage(goal));
      }
    }

    const todo = this.todoMessage();
    const nextTodo = todoKey(todo);
    if (nextTodo !== this.lastTodo) {
      this.lastTodo = nextTodo;
      this.send(this.agentId, todo);
    }

    const queue = this.queueMessage();
    const nextQueue = queueKey(queue);
    if (nextQueue !== this.lastQueue || this.canceledPromptIds.size > 0) {
      this.lastQueue = nextQueue;
      const canceledPromptIds = [...this.canceledPromptIds];
      this.canceledPromptIds.clear();
      this.send(this.agentId, {
        ...queue,
        ...(canceledPromptIds.length > 0 ? { canceled_prompt_ids: canceledPromptIds } : {}),
      });
    }
  }

  private flushContext(): void {
    this.contextChanged = false;
    const context = this.tryReadContext('flush');
    const next = contextKey(context);
    if (next === this.lastContext) return;
    this.lastContext = next;
    if (context !== undefined) this.send(this.agentId, this.contextMessage(context));
  }

  private agentMessage(): AgentEventMessage {
    this.lastState = readAgentState(this.handle, loopRunning(this.handle));
    return {
      type: 'agent',
      ...this.frameFields(),
      ...this.lastState,
    };
  }

  private contextMessage(context: ContextState): ContextEventMessage {
    return { type: 'context', ...this.frameFields(), ...context };
  }

  private goalMessage(goal: GoalState | undefined): GoalEventMessage {
    return { type: 'goal', ...this.frameFields(), goal };
  }

  private todoMessage(): TodoEventMessage {
    return { type: 'todo', ...this.frameFields(), items: readTodoItems(this.handle) };
  }

  private queueMessage(): QueueEventMessage {
    return { type: 'queue', ...this.frameFields(), inputs: readQueueItems(this.handle) };
  }

  private frameFields(): { session_id: string; agent_id: string; event_created_at: string } {
    return {
      session_id: this.sessionId,
      agent_id: this.agentId,
      event_created_at: new Date().toISOString(),
    };
  }
}

function agentKey(message: AgentEventMessage): string {
  return JSON.stringify({ ...message, event_created_at: undefined });
}

function goalKey(goal: GoalState | undefined): string {
  return goal === undefined ? '' : JSON.stringify({ ...goal, wall_clock_ms: undefined });
}

function todoKey(message: TodoEventMessage): string {
  return JSON.stringify(message.items);
}

function queueKey(message: QueueEventMessage): string {
  return JSON.stringify(message.inputs);
}

function contextKey(context: ContextState | undefined): string | undefined {
  return context === undefined ? undefined : JSON.stringify(context);
}

function loopRunning(handle: IAgentScopeHandle): boolean {
  return optionalService(handle, IAgentLoopService)?.snapshot().state === 'running';
}
