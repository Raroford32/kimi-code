import { ref, shallowReactive } from 'vue';
import { defineStore } from 'pinia';
import type { SessionTask } from '../../core/api';
import { shallowEqualRecord } from '../../core/api';
import { endedWithoutOutcome, isSwarmMemberTask, sessionTaskKey } from '../../core/client';
import { onNextFrame } from '../lib/nextFrame';
import { clientPinia } from './pinia';

const NO_TASKS: readonly SessionTask[] = Object.freeze([]);

interface QueuedTasks {
  readonly sessionId: string;
  readonly agentId: string;
  readonly tasks: Map<string, SessionTask>;
}

function listKeyOf(sessionId: string, agentId: string): string {
  return `${sessionId}\0${agentId}`;
}

export const useTasksStore = defineStore('kimi.tasks', () => {
  const taskLists = shallowReactive(new Map<string, readonly SessionTask[]>());
  const pendingTaskCancellations = ref<Record<string, true>>({});
  const pendingTaskDetachments = ref<Record<string, true>>({});
  const actionGenerationBySession = new Map<string, number>();
  const pendingCancellationSessionById = new Map<string, string>();
  const pendingDetachmentSessionById = new Map<string, string>();
  const positionsByList = new Map<string, Map<string, number>>();
  const queuedByList = new Map<string, QueuedTasks>();

  function actionGeneration(sessionId: string): number {
    return actionGenerationBySession.get(sessionId) ?? 0;
  }

  function beginTaskCancellation(sessionId: string, taskId: string): boolean {
    if (pendingTaskCancellations.value[taskId]) return false;
    pendingTaskCancellations.value[taskId] = true;
    pendingCancellationSessionById.set(taskId, sessionId);
    return true;
  }

  function endTaskCancellation(taskId: string): void {
    applyQueuedTasks();
    delete pendingTaskCancellations.value[taskId];
    pendingCancellationSessionById.delete(taskId);
  }

  function beginTaskDetachment(sessionId: string, toolCallId: string): boolean {
    if (pendingTaskDetachments.value[toolCallId]) return false;
    pendingTaskDetachments.value[toolCallId] = true;
    pendingDetachmentSessionById.set(toolCallId, sessionId);
    return true;
  }

  function endTaskDetachment(toolCallId: string): void {
    applyQueuedTasks();
    delete pendingTaskDetachments.value[toolCallId];
    pendingDetachmentSessionById.delete(toolCallId);
  }

  function tasksOf(sessionId: string, agentId: string): readonly SessionTask[] {
    return taskLists.get(listKeyOf(sessionId, agentId)) ?? NO_TASKS;
  }

  function replaceRunningTasks(
    sessionId: string,
    agentId: string,
    running: readonly SessionTask[],
    endedMembers: readonly SessionTask[] = [],
  ): void {
    applyQueuedTasks();
    const listed = new Map([...endedMembers, ...running].map((task) => [sessionTaskKey(task), task]));
    const known = tasksOf(sessionId, agentId).flatMap((task) => {
      const key = sessionTaskKey(task);
      const next = listed.get(key);
      if (next !== undefined) {
        listed.delete(key);
        return [next.state === 'running' ? next : { ...next, resultSummary: next.resultSummary ?? task.resultSummary }];
      }
      if (task.state !== 'running') return [task];
      return isSwarmMemberTask(task) ? [endedWithoutOutcome(task)] : [];
    });
    const tasks = [...known, ...listed.values()];
    const listKey = listKeyOf(sessionId, agentId);
    positionsByList.set(listKey, new Map(tasks.map((task, index) => [sessionTaskKey(task), index])));
    taskLists.set(listKey, tasks);
  }

  function upsertTasks(sessionId: string, agentId: string, changed: readonly SessionTask[]): void {
    const listKey = listKeyOf(sessionId, agentId);
    const positions = positionsByList.get(listKey) ?? new Map<string, number>();
    const tasks = [...tasksOf(sessionId, agentId)];
    let updated = false;
    for (const task of changed) {
      const key = sessionTaskKey(task);
      const position = positions.get(key) ?? tasks.length;
      const existing = tasks[position];
      if (existing !== undefined && shallowEqualRecord<unknown>({ ...existing }, { ...task })) continue;
      positions.set(key, position);
      tasks[position] = task;
      updated = true;
    }
    if (!updated) return;
    positionsByList.set(listKey, positions);
    taskLists.set(listKey, tasks);
  }

  function queueTask(sessionId: string, agentId: string, task: SessionTask): void {
    const listKey = listKeyOf(sessionId, agentId);
    let queued = queuedByList.get(listKey);
    if (queued === undefined) queuedByList.set(listKey, (queued = { sessionId, agentId, tasks: new Map() }));
    queued.tasks.set(sessionTaskKey(task), task);
    onNextFrame(applyQueuedTasks);
  }

  function applyQueuedTasks(): void {
    const queued = [...queuedByList.values()];
    queuedByList.clear();
    for (const { sessionId, agentId, tasks } of queued) upsertTasks(sessionId, agentId, [...tasks.values()]);
  }

  function $resetSession(sessionId: string): void {
    for (const [listKey, queued] of queuedByList) {
      if (queued.sessionId === sessionId) queuedByList.delete(listKey);
    }
    actionGenerationBySession.set(sessionId, actionGeneration(sessionId) + 1);
    for (const [taskId, owner] of pendingCancellationSessionById) {
      if (owner === sessionId) endTaskCancellation(taskId);
    }
    for (const [toolCallId, owner] of pendingDetachmentSessionById) {
      if (owner === sessionId) endTaskDetachment(toolCallId);
    }
    for (const listKey of taskLists.keys()) {
      if (!listKey.startsWith(listKeyOf(sessionId, ''))) continue;
      taskLists.delete(listKey);
      positionsByList.delete(listKey);
    }
  }

  function resetTasks(): void {
    queuedByList.clear();
    positionsByList.clear();
    taskLists.clear();
    pendingTaskCancellations.value = {};
    pendingTaskDetachments.value = {};
    pendingCancellationSessionById.clear();
    pendingDetachmentSessionById.clear();
    actionGenerationBySession.clear();
  }

  return {
    taskLists,
    pendingTaskCancellations,
    pendingTaskDetachments,
    tasksOf,
    replaceRunningTasks,
    upsertTasks,
    queueTask,
    applyQueuedTasks,
    actionGeneration,
    beginTaskCancellation,
    endTaskCancellation,
    beginTaskDetachment,
    endTaskDetachment,
    $resetSession,
    resetTasks,
  };
});

export function tasksStore() {
  return useTasksStore(clientPinia);
}
