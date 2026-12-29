import { effectScope, watchEffect, type EffectScope } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionTask } from '../../../src/renderer/core/api';

import { tasksStore } from '../../../src/renderer/client/stores/tasks';

function makeTask(taskId: string, overrides: Partial<SessionTask> = {}): SessionTask {
  return { taskId, kind: 'shell', state: 'running', detached: true, ...overrides };
}

beforeEach(() => {
  tasksStore().resetTasks();
});

describe('tasksStore task table', () => {
  it('appends new tasks and replaces known ones per session and agent', () => {
    const store = tasksStore();

    store.upsertTasks('s1', 'main', [makeTask('t1')]);
    store.upsertTasks('s1', 'main', [makeTask('t2')]);
    store.upsertTasks('s1', 'agent-1', [makeTask('t3')]);
    store.upsertTasks('s1', 'main', [makeTask('t1', { state: 'completed' })]);

    expect(store.tasksOf('s1', 'main').map((task) => [task.taskId, task.state])).toEqual([
      ['t1', 'completed'],
      ['t2', 'running'],
    ]);
    expect(store.tasksOf('s1', 'agent-1').map((task) => task.taskId)).toEqual(['t3']);
    expect(store.tasksOf('s2', 'main')).toEqual([]);
  });

  it('keeps the list identity when a resent task has not changed', () => {
    const store = tasksStore();
    store.upsertTasks('s1', 'main', [makeTask('t1', { resultSummary: 'done' })]);
    const before = store.tasksOf('s1', 'main');

    store.upsertTasks('s1', 'main', [makeTask('t1', { resultSummary: 'done' })]);
    expect(store.tasksOf('s1', 'main')).toBe(before);

    store.upsertTasks('s1', 'main', [makeTask('t1', { resultSummary: 'done again' })]);
    expect(store.tasksOf('s1', 'main')).not.toBe(before);
  });

  it('keeps one list for each swarm and copies only the one that changed', () => {
    const store = tasksStore();
    const member = (swarm: string, index: number, state: SessionTask['state'] = 'running') =>
      makeTask(`${swarm}-${index}`, { kind: 'subagent', parentToolCallId: swarm, swarmIndex: index, state });
    store.upsertTasks('s1', 'main', [makeTask('t1'), member('a', 1), member('a', 2), makeTask('t2'), makeTask('t3'), member('b', 1)]);
    const idsOf = () => store.taskGroupsOf('s1', 'main').map((group) => group.map((task) => task.taskId));
    expect(idsOf()).toEqual([['t1'], ['a-1', 'a-2'], ['t2', 't3'], ['b-1']]);

    const before = store.taskGroupsOf('s1', 'main');
    store.upsertTasks('s1', 'main', [member('a', 3), member('b', 1, 'completed'), makeTask('t4')]);
    const after = store.taskGroupsOf('s1', 'main');
    expect(idsOf()).toEqual([['t1'], ['a-1', 'a-2', 'a-3'], ['t2', 't3'], ['b-1'], ['t4']]);
    expect(after.map((group, index) => group === before[index])).toEqual([true, false, true, false, false]);
    expect(before[1]).toHaveLength(2);
  });

  it('does not let one list grow without end outside of swarms either', () => {
    const store = tasksStore();
    for (let index = 0; index < 1_000; index += 1) store.upsertTasks('s1', 'main', [makeTask(`t${index}`)]);
    expect(Math.max(...store.taskGroupsOf('s1', 'main').map((group) => group.length))).toBeLessThanOrEqual(256);
    expect(store.tasksOf('s1', 'main').map((task) => task.taskId)).toEqual(Array.from({ length: 1_000 }, (_, index) => `t${index}`));
  });

  it('returns a stable empty list for unknown agents', () => {
    const store = tasksStore();
    expect(store.tasksOf('s1', 'main')).toBe(store.tasksOf('s2', 'agent-1'));
  });
});

describe('tasksStore task frames', () => {
  let paint: (() => void)[] = [];
  let scope: EffectScope;

  beforeEach(() => {
    scope = effectScope();
    vi.useFakeTimers();
    paint = [];
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => paint.push(callback));
    vi.stubGlobal('cancelAnimationFrame', (handle: number) => { paint[handle - 1] = () => {}; });
  });

  afterEach(() => {
    scope.stop();
    vi.runAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function paintFrame(): void {
    for (const callback of paint.splice(0)) callback();
  }

  function readsOf(sessionId: string, read: (tasks: readonly SessionTask[]) => void): void {
    scope.run(() => { watchEffect(() => read(tasksStore().tasksOf(sessionId, 'main')), { flush: 'sync' }); });
  }

  it('shows all states that arrive before the next frame at once, each task in its latest state', () => {
    const store = tasksStore();
    const seen: string[][] = [];
    readsOf('s1', (tasks) => seen.push(tasks.map((task) => `${task.taskId} ${task.state}`)));
    for (let i = 0; i < 1_000; i++) store.queueTask('s1', 'main', makeTask(`t${i}`));
    for (let i = 0; i < 999; i++) store.queueTask('s1', 'main', makeTask(`t${i}`, { state: 'completed' }));
    expect(seen).toEqual([[]]);

    paintFrame();
    expect(seen).toHaveLength(2);
    expect(seen[1]).toHaveLength(1_000);
    expect(seen[1]!.filter((task) => task.endsWith('running'))).toEqual(['t999 running']);
  });

  it('keeps every other task as it was when one of 1,000 changes, and leaves other sessions alone', () => {
    const store = tasksStore();
    store.upsertTasks('s1', 'main', Array.from({ length: 1_000 }, (_, i) => makeTask(`t${i}`)));
    const before = store.tasksOf('s1', 'main');
    const otherReads = vi.fn();
    readsOf('s2', otherReads);
    store.queueTask('s1', 'main', makeTask('t500', { state: 'completed' }));
    paintFrame();

    const after = store.tasksOf('s1', 'main');
    expect(after.filter((task, i) => task !== before[i]).map((task) => task.taskId)).toEqual(['t500']);
    expect(otherReads).toHaveBeenCalledTimes(1);
  });

  it('applies the states without a frame when the page is not painted', async () => {
    tasksStore().queueTask('s1', 'main', makeTask('t1'));
    await vi.advanceTimersByTimeAsync(50);
    expect(tasksStore().tasksOf('s1', 'main')).toHaveLength(1);
  });

  it('applies the states it received before a list that replaces them', () => {
    const store = tasksStore();
    store.queueTask('s1', 'main', makeTask('t1', { state: 'completed' }));
    store.queueTask('s1', 'main', makeTask('t2'));
    store.replaceRunningTasks('s1', 'main', [makeTask('t3')]);
    paintFrame();
    expect(store.tasksOf('s1', 'main').map((task) => task.taskId)).toEqual(['t1', 't3']);
  });

  it('does not bring back the tasks of a session that was removed meanwhile', () => {
    const store = tasksStore();
    store.queueTask('s1', 'main', makeTask('t1'));
    store.queueTask('s2', 'main', makeTask('t2'));
    store.$resetSession('s1');
    paintFrame();
    expect(store.tasksOf('s1', 'main')).toEqual([]);
    expect(store.tasksOf('s2', 'main')).toHaveLength(1);
  });
});

describe('tasksStore swarm members after a reconnect', () => {
  function member(index: number, overrides: Partial<SessionTask> = {}): SessionTask {
    return makeTask(`agent-${index}`, {
      kind: 'subagent', detached: false, agentId: `agent-${index}`, parentToolCallId: 'swarm', swarmIndex: index, description: `Audit #${index} (explore)`, ...overrides,
    });
  }
  const states = () => tasksStore().tasksOf('s1', 'main').map((task) => [task.taskId, task.state]);

  it('keeps a member that was running and is no longer listed, as ended without a known outcome', () => {
    const store = tasksStore();
    store.upsertTasks('s1', 'main', [member(1, { state: 'completed', resultSummary: 'clean' })]);
    store.upsertTasks('s1', 'main', [member(2, { phase: 'suspended', stateReason: 'rate limit', attempt: 2, retryAt: '2026-01-01T00:01:00.000Z' })]);
    store.upsertTasks('s1', 'main', [member(3)]);

    store.replaceRunningTasks('s1', 'main', [member(3)]);

    expect(states()).toEqual([['agent-1', 'completed'], ['agent-2', 'ended'], ['agent-3', 'running']]);
    expect(store.tasksOf('s1', 'main')[1]).toMatchObject({ description: 'Audit #2 (explore)', phase: undefined, stateReason: undefined, attempt: undefined, retryAt: undefined });
  });

  it('takes the outcome of members that ended meanwhile from the server and keeps the report it already has', () => {
    const store = tasksStore();
    store.upsertTasks('s1', 'main', [member(1, { state: 'completed', resultSummary: 'clean' })]);
    store.upsertTasks('s1', 'main', [member(2)]);
    store.upsertTasks('s1', 'main', [member(3)]);

    store.replaceRunningTasks('s1', 'main', [member(3)], [member(1, { state: 'completed' }), member(2, { state: 'failed' }), member(4, { state: 'killed' })]);

    expect(states()).toEqual([['agent-1', 'completed'], ['agent-2', 'failed'], ['agent-3', 'running'], ['agent-4', 'killed']]);
    expect(store.tasksOf('s1', 'main')[0]?.resultSummary).toBe('clean');
  });

  it('fills in the outcome when the notice for a member it lost sight of arrives after all', () => {
    const store = tasksStore();
    store.upsertTasks('s1', 'main', [member(1)]);
    store.replaceRunningTasks('s1', 'main', []);
    store.upsertTasks('s1', 'main', [member(1, { state: 'completed' })]);
    expect(states()).toEqual([['agent-1', 'completed']]);
  });

  it('keeps the member of a finished swarm when a later swarm resumes the same agent', () => {
    const store = tasksStore();
    store.upsertTasks('s1', 'main', [member(3, { state: 'completed', resultSummary: 'first pass' })]);
    store.upsertTasks('s1', 'main', [member(3, { parentToolCallId: 'later-swarm', swarmIndex: 1 })]);
    expect(store.tasksOf('s1', 'main').map((task) => [task.parentToolCallId, task.swarmIndex, task.state])).toEqual([
      ['swarm', 3, 'completed'],
      ['later-swarm', 1, 'running'],
    ]);
  });
});

describe('tasksStore $resetSession / resetTasks', () => {
  it('clears the tasks and pending flags of one session without touching others', () => {
    const store = tasksStore();
    store.upsertTasks('s1', 'main', [makeTask('t1', { parentToolCallId: 'c1', detached: false })]);
    store.upsertTasks('s2', 'main', [makeTask('t2', { parentToolCallId: 'c2', detached: false })]);
    store.beginTaskCancellation('s1', 't1');
    store.beginTaskCancellation('s2', 't2');
    store.beginTaskDetachment('s1', 'c1');
    store.beginTaskDetachment('s2', 'c2');

    store.$resetSession('s1');

    expect(store.tasksOf('s1', 'main')).toEqual([]);
    expect(store.pendingTaskCancellations).toEqual({ t2: true });
    expect(store.pendingTaskDetachments).toEqual({ c2: true });
    expect(store.tasksOf('s2', 'main')).toHaveLength(1);
  });

  it('clears pending flags by owning session when two sessions share task and tool call ids', () => {
    const store = tasksStore();
    store.upsertTasks('s1', 'main', [makeTask('t1', { parentToolCallId: 'c1', detached: false })]);
    store.upsertTasks('s2', 'main', [makeTask('t1', { parentToolCallId: 'c1', detached: false })]);
    store.beginTaskCancellation('s1', 't1');
    store.beginTaskDetachment('s1', 'c1');

    store.$resetSession('s2');

    expect(store.pendingTaskCancellations).toEqual({ t1: true });
    expect(store.pendingTaskDetachments).toEqual({ c1: true });
    expect(store.tasksOf('s1', 'main')).toHaveLength(1);
  });

  it('clears an in-flight pending flag even after the task left the session list', () => {
    const store = tasksStore();
    store.upsertTasks('s1', 'main', [makeTask('t1')]);
    store.beginTaskCancellation('s1', 't1');
    store.replaceRunningTasks('s1', 'main', []);

    store.$resetSession('s1');

    expect(store.pendingTaskCancellations).toEqual({});
  });

  it('resets the table and the pending sets', () => {
    const store = tasksStore();
    store.upsertTasks('s1', 'main', [makeTask('t1')]);
    store.pendingTaskCancellations = { t1: true };
    store.pendingTaskDetachments = { c1: true };

    store.resetTasks();

    expect(store.tasksOf('s1', 'main')).toEqual([]);
    expect(store.pendingTaskCancellations).toEqual({});
    expect(store.pendingTaskDetachments).toEqual({});
  });
});
