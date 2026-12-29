import { beforeEach, describe, expect, it } from 'vitest';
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

    store.upsertTask('s1', 'main', makeTask('t1'));
    store.upsertTask('s1', 'main', makeTask('t2'));
    store.upsertTask('s1', 'agent-1', makeTask('t3'));
    store.upsertTask('s1', 'main', makeTask('t1', { state: 'completed' }));

    expect(store.tasksOf('s1', 'main').map((task) => [task.taskId, task.state])).toEqual([
      ['t1', 'completed'],
      ['t2', 'running'],
    ]);
    expect(store.tasksOf('s1', 'agent-1').map((task) => task.taskId)).toEqual(['t3']);
    expect(store.tasksOf('s2', 'main')).toEqual([]);
  });

  it('keeps the list identity when a resent task has not changed', () => {
    const store = tasksStore();
    store.upsertTask('s1', 'main', makeTask('t1', { resultSummary: 'done' }));
    const before = store.tasksOf('s1', 'main');

    store.upsertTask('s1', 'main', makeTask('t1', { resultSummary: 'done' }));
    expect(store.tasksOf('s1', 'main')).toBe(before);

    store.upsertTask('s1', 'main', makeTask('t1', { resultSummary: 'done again' }));
    expect(store.tasksOf('s1', 'main')).not.toBe(before);
  });

  it('returns a stable empty list for unknown agents', () => {
    const store = tasksStore();
    expect(store.tasksOf('s1', 'main')).toBe(store.tasksOf('s2', 'agent-1'));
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
    store.upsertTask('s1', 'main', member(1, { state: 'completed', resultSummary: 'clean' }));
    store.upsertTask('s1', 'main', member(2, { phase: 'suspended', stateReason: 'rate limit', attempt: 2, retryAt: '2026-01-01T00:01:00.000Z' }));
    store.upsertTask('s1', 'main', member(3));

    store.replaceRunningTasks('s1', 'main', [member(3)]);

    expect(states()).toEqual([['agent-1', 'completed'], ['agent-2', 'ended'], ['agent-3', 'running']]);
    expect(store.tasksOf('s1', 'main')[1]).toMatchObject({ description: 'Audit #2 (explore)', phase: undefined, stateReason: undefined, attempt: undefined, retryAt: undefined });
  });

  it('takes the outcome of members that ended meanwhile from the server and keeps the report it already has', () => {
    const store = tasksStore();
    store.upsertTask('s1', 'main', member(1, { state: 'completed', resultSummary: 'clean' }));
    store.upsertTask('s1', 'main', member(2));
    store.upsertTask('s1', 'main', member(3));

    store.replaceRunningTasks('s1', 'main', [member(3)], [member(1, { state: 'completed' }), member(2, { state: 'failed' }), member(4, { state: 'killed' })]);

    expect(states()).toEqual([['agent-1', 'completed'], ['agent-2', 'failed'], ['agent-3', 'running'], ['agent-4', 'killed']]);
    expect(store.tasksOf('s1', 'main')[0]?.resultSummary).toBe('clean');
  });

  it('fills in the outcome when the notice for a member it lost sight of arrives after all', () => {
    const store = tasksStore();
    store.upsertTask('s1', 'main', member(1));
    store.replaceRunningTasks('s1', 'main', []);
    store.upsertTask('s1', 'main', member(1, { state: 'completed' }));
    expect(states()).toEqual([['agent-1', 'completed']]);
  });

  it('keeps the member of a finished swarm when a later swarm resumes the same agent', () => {
    const store = tasksStore();
    store.upsertTask('s1', 'main', member(3, { state: 'completed', resultSummary: 'first pass' }));
    store.upsertTask('s1', 'main', member(3, { parentToolCallId: 'later-swarm', swarmIndex: 1 }));
    expect(store.tasksOf('s1', 'main').map((task) => [task.parentToolCallId, task.swarmIndex, task.state])).toEqual([
      ['swarm', 3, 'completed'],
      ['later-swarm', 1, 'running'],
    ]);
  });
});

describe('tasksStore $resetSession / resetTasks', () => {
  it('clears the tasks and pending flags of one session without touching others', () => {
    const store = tasksStore();
    store.upsertTask('s1', 'main', makeTask('t1', { parentToolCallId: 'c1', detached: false }));
    store.upsertTask('s2', 'main', makeTask('t2', { parentToolCallId: 'c2', detached: false }));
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
    store.upsertTask('s1', 'main', makeTask('t1', { parentToolCallId: 'c1', detached: false }));
    store.upsertTask('s2', 'main', makeTask('t1', { parentToolCallId: 'c1', detached: false }));
    store.beginTaskCancellation('s1', 't1');
    store.beginTaskDetachment('s1', 'c1');

    store.$resetSession('s2');

    expect(store.pendingTaskCancellations).toEqual({ t1: true });
    expect(store.pendingTaskDetachments).toEqual({ c1: true });
    expect(store.tasksOf('s1', 'main')).toHaveLength(1);
  });

  it('clears an in-flight pending flag even after the task left the session list', () => {
    const store = tasksStore();
    store.upsertTask('s1', 'main', makeTask('t1'));
    store.beginTaskCancellation('s1', 't1');
    store.replaceRunningTasks('s1', 'main', []);

    store.$resetSession('s1');

    expect(store.pendingTaskCancellations).toEqual({});
  });

  it('resets the table and the pending sets', () => {
    const store = tasksStore();
    store.upsertTask('s1', 'main', makeTask('t1'));
    store.pendingTaskCancellations = { t1: true };
    store.pendingTaskDetachments = { c1: true };

    store.resetTasks();

    expect(store.tasksBySession).toEqual({});
    expect(store.pendingTaskCancellations).toEqual({});
    expect(store.pendingTaskDetachments).toEqual({});
  });
});
