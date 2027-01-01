import { isProviderRateLimitError } from '#/features/providerCatalog/catalog/errors';
import { type TokenUsage } from '@moonshot-ai/core/llm/usage';
import { DEFAULT_TASK_STOP_GRACE_MS } from '@moonshot-ai/core/task/control';
import * as retry from 'retry';

import type { IDisposable } from '#/_base/di/lifecycle';
import { isStoppedByUser } from '#/_base/utils/abort';
import { readRetryAfterMs } from '#/_base/utils/retry';
import { MAX_TIMER_DELAY_MS, setClampedTimeout } from '#/_base/utils/timer';
import { BugIndicatingError, Error2, ErrorCodes } from '#/errors';
import type { SubagentSpawnPlan } from '#/features/subagent/session/spawn';
import type { HostPressure, IHostPressureService } from '#/features/swarm/app/hostPressure';
import { DEFAULT_SWARM_RETRY_MAX_DELAY_MS, DEFAULT_SWARM_STOP_GRACE_MS } from '#/features/swarm/configSection';
import { LaunchPacer } from './launchPacer';
import type { SessionSwarmRunResult, SessionSwarmTask } from './sessionSwarm';
import type { SwarmProgress, SwarmWaitReason } from './swarmProgress';
import { TimeLimit } from './timeLimit';

export interface AgentRunAttemptOptions {
  readonly parentToolCallId: string;
  readonly parentToolCallUuid?: string;
  readonly prompt: string;
  readonly description: string;
  readonly swarmIndex?: number;
  readonly runInBackground: boolean;
  readonly signal: AbortSignal;
  /** The server has created the subagent. What is left until it is ready, such as asking git about the repository, is no work for the server. */
  readonly onCreated?: () => void;
  readonly onReady?: () => void;
  readonly onModelAnswered?: () => void;
  readonly onModelRefused?: () => void;
  readonly onModelWait?: (waiting: boolean) => void;
  readonly suppressRateLimitFailureEvent?: boolean;
}

export interface AgentSpawnAttemptOptions extends AgentRunAttemptOptions {
  readonly profileName: string;
  readonly swarmItem?: string;
  readonly plan: SubagentSpawnPlan;
}

export type AgentRunAttemptHandle = {
  readonly agentId: string;
  readonly profileName: string;
  readonly model?: string;
  readonly thinkingEffort?: string;
  readonly completion: Promise<{
    readonly result: string;
    readonly usage?: TokenUsage;
    readonly stopReason?: string;
  }>;
};

const RATE_LIMIT_RETRY_BASE_MS = 3000;
const RATE_LIMIT_RETRY_FACTOR = 2;
// By then the waits between the retries have grown to a minute, and each retry was itself refused several times.
const REFUSALS_THAT_SINGLE_OUT = 6;
const RATE_LIMIT_SUSPENDED_REASON = 'Provider rate limit; subagent requeued for retry.';
const MEMBER_STOPPED_MESSAGE = 'The user stopped this subagent.';
// The tool executor drops the result of a stopped AgentSwarm call after DEFAULT_TASK_STOP_GRACE_MS, and the parent would lose every member's report.
const USER_STOP_GRACE_MS = DEFAULT_TASK_STOP_GRACE_MS / 2;

const LONGEST_LAUNCH_PAUSE_MS = 60_000;
const AGENT_SWARM_MAX_CONCURRENCY_ENV = 'KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY';
const WARMUP_SIGNAL_TIMEOUT_MS = 10_000;
// Creating subagents is work for the server's one thread, so it takes as long however many are under way. But while the server is busy with those that run, each creation waits for its turn dozens of times, and one after the other they would hardly get ahead. In a swarm of 1,000, 8 at once were as good as 16 or 64, and the server answered sooner.
const CREATED_AT_ONCE = 8;
// One that takes longer waits for something else, or for a server that is very busy. The others do not wait for it.
const LONG_CREATION_MS = 1000;

export type QueuedAgentRunTask<T = unknown> = SessionSwarmTask<T>;

export type AgentRunResult<T = unknown> = SessionSwarmRunResult<T>;

export type QueuedAgentRunResult<T = unknown> = SessionSwarmRunResult<T>;

export type AgentRunSuspendedEvent = {
  readonly task: QueuedAgentRunTask;
  readonly agentId: string;
  readonly reason: string;
  readonly attempt?: number;
  readonly retryAt?: number;
};

export type AgentRunAbandonedEvent = {
  readonly task: QueuedAgentRunTask;
  readonly agentId: string;
  readonly outcome: 'cancelled' | 'failed';
  readonly error?: string;
};

export type AgentRunBatchLauncher = {
  spawn(options: AgentSpawnAttemptOptions): Promise<AgentRunAttemptHandle>;
  resume(agentId: string, options: AgentRunAttemptOptions): Promise<AgentRunAttemptHandle>;
  retry(agentId: string, options: AgentRunAttemptOptions): Promise<AgentRunAttemptHandle>;
  suspended?(event: AgentRunSuspendedEvent): void;
  abandoned?(event: AgentRunAbandonedEvent): void;
};

type RateLimitedOutcome = {
  readonly type: 'rate_limited';
  readonly agentId: string;
  readonly error: string;
  readonly retryAfterMs: number | undefined;
};

type AttemptOutcome<T> = AgentRunResult<T> | RateLimitedOutcome;

type TaskState<T> = {
  readonly index: number;
  readonly task: QueuedAgentRunTask<T>;
  agentId?: string;
  retryAgentId?: string;
  attempts: number;
  refusals: number;
  refusedSince: number;
  refusedAt: number;
  retryAt: number;
  started: boolean;
  abandoned: boolean;
};

type ActiveAttempt<T> = {
  readonly state: TaskState<T>;
  readonly controller: AbortController;
  cleanup: () => void;
  stopTimer: ReturnType<typeof setTimeout> | undefined;
  readonly pace: number;
  readonly launchedAt: number;
  ready: boolean;
  answered: boolean;
  refusing: boolean;
  outvoted: boolean;
  waiting: boolean;
  timeLimit: TimeLimit | undefined;
  timedOut: boolean;
};

type LaunchWait = {
  readonly reason: SwarmWaitReason;
  readonly at?: number;
};

export type AgentRunBatchOptions<T = unknown> = {
  readonly maxConcurrency?: number;
  readonly launchIntervalMs?: number;
  readonly retryMaxDelayMs?: number;
  readonly retryBudgetMs?: number;
  readonly stopGraceMs?: number;
  /** The first member runs alone until the provider has what all prompts begin with in its cache. */
  readonly warmsUp?: boolean;
  readonly hostPressure?: Pick<IHostPressureService, 'watch'>;
  readonly signal?: AbortSignal;
  readonly onStarted?: (task: QueuedAgentRunTask<T>, handle: AgentRunAttemptHandle) => void;
  readonly onSettled?: (result: AgentRunResult<T>) => void;
  readonly onProgress?: (progress: SwarmProgress) => void;
};

export class AgentRunBatch<T> {
  private readonly states: Array<TaskState<T>>;
  private readonly queued: Set<TaskState<T>>;
  private readonly suspended = new Set<TaskState<T>>();
  private readonly active = new Set<ActiveAttempt<T>>();
  private readonly results: Array<AgentRunResult<T> | undefined>;
  private readonly settled = { completed: 0, failed: 0, aborted: 0 };
  private readonly controller = new AbortController();
  private readonly batchSignal: AbortSignal | undefined;
  private readonly batchAbortListener: () => void;
  private readonly pendingStopUnlinks: Array<() => void> = [];
  private readonly maxConcurrency: number | undefined;
  private readonly retryMaxDelayMs: number;
  private readonly retryBudgetMs: number | undefined;
  private readonly stopGraceMs: number;
  private readonly pacer: LaunchPacer;
  /** In the order in which they were launched. */
  private readonly creating = new Set<ActiveAttempt<T>>();
  private launched = false;
  private retriedLast = false;
  private warmupEndsAt = Number.NEGATIVE_INFINITY;
  private answeredAt = Number.NEGATIVE_INFINITY;
  private newestAnsweredLaunch = Number.NEGATIVE_INFINITY;
  private hostPressureWatch: IDisposable | undefined;
  private pressure: HostPressure = 'none';
  private activeUnderPressure = Number.POSITIVE_INFINITY;
  private epochOffset = Date.now() - performance.now();
  private wakeupTimer: ReturnType<typeof setTimeout> | undefined;
  private wait: LaunchWait | undefined;
  private lastError: string | undefined;
  private reported: SwarmProgress | undefined;
  private launching = false;
  private rescheduling = false;
  private resolve: ((results: Array<AgentRunResult<T>>) => void) | undefined;
  private reject: ((error: unknown) => void) | undefined;
  private finished = false;
  private started = false;

  constructor(
    private readonly launcher: AgentRunBatchLauncher,
    tasks: readonly QueuedAgentRunTask<T>[],
    private readonly options: AgentRunBatchOptions<T> = {},
  ) {
    this.maxConcurrency = options.maxConcurrency;
    this.retryMaxDelayMs = unlimitedWhenZero(options.retryMaxDelayMs ?? DEFAULT_SWARM_RETRY_MAX_DELAY_MS);
    this.retryBudgetMs = options.retryBudgetMs === undefined ? undefined : unlimitedWhenZero(options.retryBudgetMs);
    this.stopGraceMs = options.stopGraceMs ?? DEFAULT_SWARM_STOP_GRACE_MS;
    this.pacer = new LaunchPacer(options.launchIntervalMs);
    this.states = tasks.map((task, index) => ({
      index,
      task,
      attempts: 0,
      refusals: 0,
      refusedSince: 0,
      refusedAt: 0,
      retryAt: 0,
      started: false,
      abandoned: false,
    }));
    this.queued = new Set(this.states);
    this.results = Array.from({ length: tasks.length });
    this.batchSignal = options.signal;
    this.batchAbortListener = () => {
      this.controller.abort(this.batchSignal?.reason);
      if (isStoppedByUser(this.batchSignal?.reason)) {
        this.finishWithUserCancellation();
      } else {
        this.fail(this.batchSignal?.reason ?? new Error('Aborted'));
      }
    };
  }

  run(): Promise<Array<AgentRunResult<T>>> {
    if (this.started) {
      throw new BugIndicatingError('AgentRunBatch.run() can only be called once.');
    }
    this.started = true;

    return new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;

      if (this.states.length === 0) {
        resolve([]);
        return;
      }

      if (this.batchSignal?.aborted === true) {
        this.batchAbortListener();
        return;
      }

      this.batchSignal?.addEventListener('abort', this.batchAbortListener, { once: true });
      for (const state of this.states) this.watchPendingStop(state);
      this.hostPressureWatch = this.options.hostPressure?.watch((pressure) => this.hostPressureChanged(pressure), () => this.active.size);
      this.schedule();
    });
  }

  private schedule(): void {
    if (this.finished || this.launching) return;
    this.clearWakeup();
    this.launching = true;
    this.wait = this.launchUntilHeld();
    this.launching = false;
    if (this.finished) return;
    if (this.unfinished === 0) {
      this.end('failed', this.results as Array<AgentRunResult<T>>);
      return;
    }
    if (this.wait?.at !== undefined) this.wakeUpAt(this.wait.at);
    this.reportProgress();
  }

  private launchUntilHeld(): LaunchWait | undefined {
    while (!this.controller.signal.aborted && this.queued.size + this.suspended.size > 0) {
      const now = performance.now();
      const wait = this.waitBeforeLaunch(now);
      if (wait !== undefined) return wait;
      this.startAttempt(this.takeNext(now), now);
    }
    return undefined;
  }

  private rescheduleSoon(): void {
    if (this.rescheduling) return;
    this.rescheduling = true;
    queueMicrotask(() => {
      this.rescheduling = false;
      this.schedule();
    });
  }

  private waitBeforeLaunch(now: number): LaunchWait | undefined {
    if (this.maxConcurrency !== undefined && this.active.size >= this.maxConcurrency) {
      return { reason: 'concurrency_limit' };
    }
    if (this.active.size >= this.activeUnderPressure) return { reason: this.pressure === 'slow' ? 'host_pressure' : 'low_memory' };
    const pacedAt = this.warmupEndsAt > now ? this.warmupEndsAt : Math.max(this.pacer.nextLaunchAt, this.nextCreationAt(now));
    const retryAt = this.queued.size > 0 ? now : this.earliestRetryAt();
    const at = Math.max(pacedAt, retryAt);
    if (at <= now) return undefined;
    const limited = this.pacer.slowedDown || retryAt > now;
    return { at, reason: limited ? 'rate_limit' : 'launch_pacing' };
  }

  // When the user has set a time between two starts, it holds however long they take.
  private nextCreationAt(now: number): number {
    if ((this.options.launchIntervalMs ?? 0) > 0) return now;
    const underWay = [...this.creating].filter(({ launchedAt }) => now - launchedAt < LONG_CREATION_MS);
    return underWay.length < CREATED_AT_ONCE ? now : underWay[0]!.launchedAt + LONG_CREATION_MS;
  }

  // Members that end free memory only when V8 collects it, so a member may take the place of one that ended. Each reading that still finds too little memory takes away one more place, but never the last.
  private hostPressureChanged(pressure: HostPressure): void {
    this.pressure = pressure;
    this.activeUnderPressure = this.placesUnder(pressure);
    this.rescheduleSoon();
  }

  private placesUnder(pressure: HostPressure): number {
    switch (pressure) {
      case 'none':
        return Number.POSITIVE_INFINITY;
      case 'slow':
      case 'filling':
        return Number.isFinite(this.activeUnderPressure) ? this.activeUnderPressure : Math.max(1, this.active.size);
      case 'full':
        return Math.max(1, this.active.size - 1);
      default: {
        const unhandled: never = pressure;
        return unhandled;
      }
    }
  }

  // A member that the provider keeps refusing is due again and again. Taking turns keeps it from holding back those that have not started yet.
  private takeNext(now: number): TaskState<T> {
    const [fresh] = this.queued;
    const due = this.retriedLast && fresh !== undefined ? undefined : this.dueRetry(now);
    this.retriedLast = due !== undefined;
    const next = due ?? fresh!;
    this.suspended.delete(next);
    this.queued.delete(next);
    return next;
  }

  private dueRetry(now: number): TaskState<T> | undefined {
    for (const state of this.suspended) if (state.retryAt <= now) return state;
    return undefined;
  }

  private earliestRetryAt(): number {
    let earliest = Number.POSITIVE_INFINITY;
    for (const { retryAt } of this.suspended) earliest = Math.min(earliest, retryAt);
    return earliest;
  }

  private wakeUpAt(at: number): void {
    this.wakeupTimer = setClampedTimeout(() => {
      this.wakeupTimer = undefined;
      this.schedule();
    }, Math.ceil(at - performance.now()));
  }

  private endWarmup(): boolean {
    if (this.warmupEndsAt <= performance.now()) return false;
    this.warmupEndsAt = Number.NEGATIVE_INFINITY;
    this.pacer.skipInterval();
    return true;
  }

  private epochOf(at: number): number {
    const offset = Date.now() - performance.now();
    if (Math.abs(offset - this.epochOffset) > 1000) this.epochOffset = offset;
    return Math.round(at + this.epochOffset);
  }

  private get unfinished(): number {
    const { completed, failed, aborted } = this.settled;
    return this.states.length - completed - failed - aborted;
  }

  private reportProgress(): void {
    const { onProgress } = this.options;
    if (onProgress === undefined) return;
    const progress: SwarmProgress = {
      total: this.states.length,
      queued: this.queued.size,
      running: this.active.size,
      waitingForModel: [...this.active].filter(({ waiting }) => waiting).length,
      suspended: this.suspended.size,
      ...this.settled,
      nextAttemptAt: this.wait?.at === undefined ? undefined : this.epochOf(this.wait.at),
      waitReason: this.wait?.reason,
      lastError: this.lastError,
    };
    const { reported } = this;
    if (reported !== undefined && Object.entries(progress).every(([key, value]) => reported[key as keyof SwarmProgress] === value)) return;
    this.reported = progress;
    onProgress(progress);
  }

  private startAttempt(state: TaskState<T>, now: number): void {
    state.attempts += 1;
    if (!this.launched) {
      this.launched = true;
      if (this.options.warmsUp === true) this.warmupEndsAt = now + WARMUP_SIGNAL_TIMEOUT_MS;
    }

    const attempt: ActiveAttempt<T> = {
      state,
      controller: new AbortController(),
      cleanup: () => {},
      stopTimer: undefined,
      pace: this.pacer.launched(now),
      launchedAt: now,
      ready: false,
      answered: false,
      refusing: false,
      outvoted: state.refusals > 0 && this.newestAnsweredLaunch >= state.refusedAt,
      waiting: false,
      timeLimit: undefined,
      timedOut: false,
    };
    attempt.controller.signal.addEventListener('abort', () => this.expectStop(attempt), { once: true });
    attempt.cleanup = this.linkAttemptSignals(attempt, state.task);
    this.creating.add(attempt);
    this.active.add(attempt);

    this.runAttempt(attempt).then(
      (outcome) => {
        clearTimeout(attempt.stopTimer);
        this.handleAttemptOutcome(attempt, outcome);
      },
      (error) => {
        clearTimeout(attempt.stopTimer);
        this.handleAttemptError(attempt, error);
      },
    );
  }

  private expectStop(attempt: ActiveAttempt<T>): void {
    const graceMs = isStoppedByUser(attempt.controller.signal.reason) ? USER_STOP_GRACE_MS : this.stopGraceMs;
    if (graceMs <= 0) return;
    attempt.stopTimer = setClampedTimeout(() => this.giveUpOn(attempt, graceMs), graceMs);
  }

  private giveUpOn(attempt: ActiveAttempt<T>, graceMs: number): void {
    const { state } = attempt;
    const outcome = this.failedAttemptOutcome(attempt, attempt.controller.signal.reason);
    if (outcome.status === 'aborted') {
      this.abandon(state, 'cancelled');
    } else {
      outcome.error += ` It did not stop within ${graceMs / 1000} s and may still be running.`;
      this.abandon(state, 'failed', outcome.error);
    }
    if (!this.releaseAttempt(attempt)) return;
    this.record(state.index, outcome);
    this.schedule();
  }

  private abandon(state: TaskState<T>, outcome: AgentRunAbandonedEvent['outcome'], error?: string): void {
    if (state.agentId === undefined || state.abandoned) return;
    state.abandoned = true;
    this.launcher.abandoned?.({ task: state.task, agentId: state.agentId, outcome, error });
  }

  private async runAttempt(attempt: ActiveAttempt<T>): Promise<AttemptOutcome<T>> {
    const task = attempt.state.task;
    const runOptions: AgentRunAttemptOptions = {
      parentToolCallId: task.parentToolCallId,
      parentToolCallUuid: task.parentToolCallUuid,
      prompt: task.prompt,
      description: task.description,
      swarmIndex: task.swarmIndex,
      runInBackground: task.runInBackground,
      signal: attempt.controller.signal,
      onCreated: () => {
        this.markAttemptCreated(attempt);
      },
      onReady: () => {
        this.markAttemptReady(attempt);
      },
      onModelAnswered: () => {
        this.markAttemptAnswered(attempt);
      },
      onModelRefused: () => {
        attempt.refusing = true;
      },
      onModelWait: (waiting) => {
        this.markAttemptWaiting(attempt, waiting);
      },
      suppressRateLimitFailureEvent: true,
    };

    let handle: AgentRunAttemptHandle;
    try {
      attempt.controller.signal.throwIfAborted();
      if (attempt.state.retryAgentId !== undefined) {
        handle = await this.launcher.retry(attempt.state.retryAgentId, runOptions);
      } else if (task.kind === 'resume') {
        handle = await this.launcher.resume(task.resumeAgentId, runOptions);
      } else {
        const spawnOptions: AgentSpawnAttemptOptions = {
          profileName: task.profileName,
          swarmItem: task.swarmItem,
          plan: task.plan,
          ...runOptions,
        };
        handle = await this.launcher.spawn(spawnOptions);
      }
    } catch (error) {
      return this.failedAttemptOutcome(attempt, error);
    }

    if (!this.active.has(attempt)) {
      void handle.completion.catch(() => {});
      return this.failedAttemptOutcome(attempt, attempt.controller.signal.reason);
    }
    attempt.state.agentId = handle.agentId;
    this.options.onStarted?.(task, handle);
    try {
      const completion = await handle.completion;
      return {
        task,
        agentId: handle.agentId,
        status: 'completed',
        result: completion.result,
        usage: completion.usage,
        stopReason: completion.stopReason,
      };
    } catch (error) {
      if (isProviderRateLimitError(error)) {
        return {
          type: 'rate_limited',
          agentId: handle.agentId,
          error: this.attemptErrorMessage(attempt, error, 'failed'),
          retryAfterMs: readRetryAfterMs(error) ?? undefined,
        };
      }

      return this.failedAttemptOutcome(attempt, error);
    }
  }

  private failedAttemptOutcome(attempt: ActiveAttempt<T>, error: unknown): AgentRunResult<T> & { error: string } {
    const status = isStoppedByUser(error) ||
      (attempt.controller.signal.aborted && isStoppedByUser(attempt.controller.signal.reason))
      ? 'aborted'
      : 'failed';
    return {
      task: attempt.state.task,
      agentId: attempt.state.agentId,
      status,
      state: attempt.state.agentId === undefined ? 'not_started' : 'started',
      error: this.attemptErrorMessage(attempt, error, status),
    };
  }

  private markAttemptCreated(attempt: ActiveAttempt<T>): void {
    if (this.creating.delete(attempt)) this.schedule();
  }

  private markAttemptReady(attempt: ActiveAttempt<T>): void {
    if (this.finished || attempt.ready || !this.active.has(attempt)) return;
    attempt.ready = true;
    attempt.state.started = true;
    this.markAttemptCreated(attempt);
  }

  private markAttemptAnswered(attempt: ActiveAttempt<T>): void {
    if (this.finished || !this.active.has(attempt)) return;
    this.answeredAt = performance.now();
    this.newestAnsweredLaunch = Math.max(this.newestAnsweredLaunch, attempt.launchedAt);
    attempt.refusing = false;
    attempt.outvoted = false;
    if (attempt.answered) return;
    attempt.answered = true;
    if (!this.endWarmup()) this.pacer.answered(attempt.pace);
    this.outvoteOlderRefusals(attempt);
    this.schedule();
  }

  // The provider still takes new members, so one that it keeps refusing must not slow down the start of the others.
  private outvoteOlderRefusals(answered: ActiveAttempt<T>): void {
    for (const attempt of this.active) {
      if (attempt.refusing && attempt.launchedAt < answered.launchedAt) attempt.outvoted = true;
    }
  }

  // How long a request waits for its turn depends on the other members, so that time does not count for the time limit.
  private markAttemptWaiting(attempt: ActiveAttempt<T>, waiting: boolean): void {
    if (this.finished || attempt.waiting === waiting || !this.active.has(attempt)) return;
    attempt.waiting = waiting;
    if (waiting) attempt.timeLimit?.pause();
    else attempt.timeLimit?.resume();
    this.reportProgress();
  }

  private slowDown(retryAfterMs: number | undefined): void {
    this.endWarmup();
    this.pacer.refused(performance.now(), retryAfterMs === undefined ? undefined : Math.min(retryAfterMs, this.retryMaxDelayMs, LONGEST_LAUNCH_PAUSE_MS));
  }

  private handleAttemptOutcome(attempt: ActiveAttempt<T>, outcome: AttemptOutcome<T>): void {
    if (!this.releaseAttempt(attempt)) return;
    if (this.finished) return;

    if ('status' in outcome) {
      this.record(attempt.state.index, outcome);
    } else {
      this.requeueRateLimited(attempt, outcome);
    }
    this.schedule();
  }

  private handleAttemptError(attempt: ActiveAttempt<T>, error: unknown): void {
    if (!this.releaseAttempt(attempt)) return;
    if (this.finished) return;
    this.record(attempt.state.index, {
      task: attempt.state.task,
      agentId: attempt.state.agentId,
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
    });
    this.schedule();
  }

  private record(index: number, result: AgentRunResult<T>): void {
    this.results[index] = result;
    this.settled[result.status] += 1;
    this.options.onSettled?.(result);
  }

  private watchPendingStop(state: TaskState<T>): void {
    const signal = state.task.signal;
    if (signal === undefined || signal === this.batchSignal) return;
    const stop = (): void => {
      this.stopPending(state);
    };
    if (signal.aborted) {
      stop();
      return;
    }
    signal.addEventListener('abort', stop, { once: true });
    this.pendingStopUnlinks.push(() => {
      signal.removeEventListener('abort', stop);
    });
  }

  private stopPending(state: TaskState<T>): void {
    if (this.finished || this.batchSignal?.aborted === true) return;
    if (!this.queued.delete(state) && !this.suspended.delete(state)) return;
    this.abandon(state, 'cancelled');
    const reason = state.task.signal?.reason;
    const stoppedByUser = isStoppedByUser(reason);
    this.record(state.index, {
      task: state.task,
      agentId: state.agentId,
      status: stoppedByUser ? 'aborted' : 'failed',
      state: state.started || state.agentId !== undefined ? 'started' : 'not_started',
      error: stoppedByUser ? MEMBER_STOPPED_MESSAGE : reason instanceof Error ? reason.message : String(reason),
    });
    // The signal that stopped this member may be about to stop the rest, so launch nothing before it has reached them.
    this.rescheduleSoon();
  }

  private releaseAttempt(attempt: ActiveAttempt<T>): boolean {
    if (!this.active.delete(attempt)) return false;
    attempt.cleanup();
    this.creating.delete(attempt);
    this.endWarmup();
    return true;
  }

  private requeueRateLimited(attempt: ActiveAttempt<T>, { agentId, error, retryAfterMs }: RateLimitedOutcome): void {
    const { state } = attempt;
    const now = performance.now();
    this.lastError = error;
    if (!attempt.outvoted) this.slowDown(retryAfterMs);
    if (attempt.answered || state.refusals === 0) {
      state.refusals = 0;
      state.refusedSince = now;
    }
    state.refusals += 1;
    state.refusedAt = now;
    state.retryAt = now + Math.min(retryAfterMs ?? this.retryDelayMs(state.refusals), MAX_TIMER_DELAY_MS);

    const gaveUp = this.reasonToGiveUpOn(attempt);
    if (gaveUp !== undefined || this.unfinished === 1) {
      const message = gaveUp === undefined ? error : `${error} (gave up: ${gaveUp})`;
      this.abandon(state, 'failed', message);
      this.record(state.index, { task: state.task, agentId, status: 'failed', state: 'started', error: message });
      return;
    }

    state.retryAgentId = agentId;
    this.suspended.add(state);
    this.launcher.suspended?.({
      task: state.task,
      agentId,
      reason: RATE_LIMIT_SUSPENDED_REASON,
      attempt: state.attempts + 1,
      retryAt: this.epochOf(Math.max(state.retryAt, this.pacer.nextLaunchAt)),
    });
  }

  private reasonToGiveUpOn({ state, waiting }: ActiveAttempt<T>): string | undefined {
    if (this.retryBudgetMs === undefined) {
      return this.isSingledOut(state) ? 'the provider kept refusing this subagent while it answered others' : undefined;
    }
    // A request that failed while it was still in line has waited there for the whole budget.
    const usedUp = waiting ? Number.isFinite(this.retryBudgetMs) : state.retryAt - state.refusedSince > this.retryBudgetMs;
    return usedUp ? `the retry budget of ${this.retryBudgetMs / 1000} s is used up` : undefined;
  }

  /**
   * Whether more retries are pointless: the provider answered others after it began to refuse this member, and by now
   * no other member is left that could make room by ending. While the provider refuses everybody, the swarm waits.
   */
  private isSingledOut(state: TaskState<T>): boolean {
    if (state.refusals < REFUSALS_THAT_SINGLE_OUT || this.answeredAt < state.refusedSince) return false;
    return this.queued.size === 0 && [...this.active].every(({ refusing }) => refusing);
  }

  private retryDelayMs(refusals: number): number {
    return retry.createTimeout(refusals - 1, {
      minTimeout: RATE_LIMIT_RETRY_BASE_MS,
      maxTimeout: this.retryMaxDelayMs,
      factor: RATE_LIMIT_RETRY_FACTOR,
      randomize: false,
    });
  }

  private finishWithUserCancellation(): void {
    if (this.finished) return;
    this.abandonSuspended();
    this.end(
      'aborted',
      this.states.map((state) => {
        const result = this.results[state.index];
        if (result !== undefined) return result;

        if (state.started || state.agentId !== undefined) {
          return {
            task: state.task,
            agentId: state.agentId,
            status: 'aborted',
            state: 'started',
            error:
              'The user manually interrupted this subagent batch before this subagent finished.',
          };
        }

        return {
          task: state.task,
          status: 'aborted',
          state: 'not_started',
          error:
            'The user manually interrupted this subagent batch before this subagent was started.',
        };
      }),
    );
  }

  private end(unfinished: 'failed' | 'aborted', results?: Array<AgentRunResult<T>>): void {
    this.finished = true;
    this.cleanup();
    this.settled[unfinished] += this.unfinished;
    this.queued.clear();
    this.suspended.clear();
    this.wait = undefined;
    this.reportProgress();
    if (results !== undefined) this.resolve?.(results);
  }

  private fail(error: unknown): void {
    if (this.finished) return;
    this.abandonSuspended();
    this.finished = true;
    this.controller.abort(error);
    this.end('failed');
    this.reject?.(error);
  }

  private abandonSuspended(): void {
    for (const state of this.suspended) this.abandon(state, 'cancelled');
    for (const attempt of this.active) {
      if (!attempt.ready) this.abandon(attempt.state, 'cancelled');
    }
  }

  private cleanup(): void {
    this.batchSignal?.removeEventListener('abort', this.batchAbortListener);
    for (const unlink of this.pendingStopUnlinks) unlink();
    this.pendingStopUnlinks.length = 0;
    this.hostPressureWatch?.dispose();
    this.clearWakeup();
    for (const attempt of this.active.values()) {
      attempt.cleanup();
    }
    this.active.clear();
  }

  private clearWakeup(): void {
    clearTimeout(this.wakeupTimer);
    this.wakeupTimer = undefined;
  }

  private linkAttemptSignals(attempt: ActiveAttempt<T>, task: QueuedAgentRunTask<T>): () => void {
    const abortFromBatch = () => {
      attempt.controller.abort(this.controller.signal.reason);
    };
    const abortFromTask = () => {
      attempt.controller.abort(task.signal?.reason);
      if (!isStoppedByUser(task.signal?.reason)) this.fail(task.signal?.reason ?? new Error('Aborted'));
    };
    if (task.timeout !== undefined && task.timeout > 0) {
      attempt.timeLimit = new TimeLimit(task.timeout, () => {
        attempt.timedOut = true;
        attempt.controller.abort(new Error('Subagent timed out.'));
      });
    }

    if (this.controller.signal.aborted) {
      abortFromBatch();
    } else if (task.signal?.aborted === true) {
      abortFromTask();
    } else {
      this.controller.signal.addEventListener('abort', abortFromBatch, { once: true });
      task.signal?.addEventListener('abort', abortFromTask, { once: true });
    }

    return () => {
      attempt.timeLimit?.dispose();
      this.controller.signal.removeEventListener('abort', abortFromBatch);
      task.signal?.removeEventListener('abort', abortFromTask);
    };
  }

  private attemptErrorMessage(
    attempt: ActiveAttempt<T>,
    error: unknown,
    status: AgentRunResult<T>['status'],
  ): string {
    if (attempt.timedOut && attempt.state.task.timeout !== undefined) {
      return 'Subagent timed out.';
    }
    if (status === 'aborted') {
      return this.controller.signal.aborted ? 'The user manually interrupted this subagent batch.' : MEMBER_STOPPED_MESSAGE;
    }
    return error instanceof Error ? error.message : String(error);
  }
}

function unlimitedWhenZero(value: number): number {
  return value === 0 ? Number.POSITIVE_INFINITY : value;
}

export function resolveSwarmMaxConcurrency(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number | undefined {
  const raw = env[AGENT_SWARM_MAX_CONCURRENCY_ENV];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error2(
      ErrorCodes.VALIDATION_FAILED,
      `${AGENT_SWARM_MAX_CONCURRENCY_ENV} must be a positive integer, got ${JSON.stringify(raw)}.`,
      { details: { value: raw } },
    );
  }
  return value;
}
