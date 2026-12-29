import { ref, shallowReactive } from 'vue';
import { defineStore } from 'pinia';
import type { SessionTask } from '../../core/api';
import { shallowEqualRecord } from '../../core/api';
import { endedWithoutOutcome, isSwarmMemberTask, sessionTaskKey } from '../../core/client';
import { onNextFrame } from '../lib/nextFrame';
import { clientPinia } from './pinia';

export type TaskGroup = readonly SessionTask[];

interface Place {
  readonly group: number;
  readonly index: number;
}

const LARGEST_GROUP_OUTSIDE_SWARMS = 256;
const NO_TASKS: readonly SessionTask[] = Object.freeze([]);
const NO_GROUPS: readonly TaskGroup[] = Object.freeze([]);
const listsOfGroups = new WeakMap<readonly TaskGroup[], readonly SessionTask[]>([[NO_GROUPS, NO_TASKS]]);

interface QueuedTasks {
  readonly sessionId: string;
  readonly agentId: string;
  readonly tasks: Map<string, SessionTask>;
}

function listKeyOf(sessionId: string, agentId: string): string {
  return `${sessionId}\0${agentId}`;
}

function swarmOf(task: SessionTask | undefined): string | undefined {
  return task !== undefined && isSwarmMemberTask(task) ? task.parentToolCallId : undefined;
}

function nextPlace(groups: readonly TaskGroup[], task: SessionTask): Place {
  const swarm = swarmOf(task);
  const group = groups.findLastIndex((tasks, index) => swarmOf(tasks[0]) === swarm
    && (swarm !== undefined || (index === groups.length - 1 && tasks.length < LARGEST_GROUP_OUTSIDE_SWARMS)));
  return group < 0 ? { group: groups.length, index: 0 } : { group, index: groups[group]!.length };
}

function withTasks(groups: readonly TaskGroup[], places: Map<string, Place>, changed: readonly SessionTask[]): readonly TaskGroup[] {
  const next: SessionTask[][] = [...groups] as SessionTask[][];
  const copied = new Set<number>();
  for (const task of changed) {
    const key = sessionTaskKey(task);
    const place = places.get(key) ?? nextPlace(next, task);
    const existing = next[place.group]?.[place.index];
    if (existing !== undefined && shallowEqualRecord<unknown>({ ...existing }, { ...task })) continue;
    if (!copied.has(place.group)) next[place.group] = [...(next[place.group] ?? [])];
    copied.add(place.group);
    places.set(key, place);
    next[place.group]![place.index] = task;
  }
  return copied.size === 0 ? groups : next;
}

export const useTasksStore = defineStore('kimi.tasks', () => {
  const taskGroups = shallowReactive(new Map<string, readonly TaskGroup[]>());
  const pendingTaskCancellations = ref<Record<string, true>>({});
  const pendingTaskDetachments = ref<Record<string, true>>({});
  const actionGenerationBySession = new Map<string, number>();
  const pendingCancellationSessionById = new Map<string, string>();
  const pendingDetachmentSessionById = new Map<string, string>();
  const placesByList = new Map<string, Map<string, Place>>();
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

  function taskGroupsOf(sessionId: string, agentId: string): readonly TaskGroup[] {
    return taskGroups.get(listKeyOf(sessionId, agentId)) ?? NO_GROUPS;
  }

  function tasksOf(sessionId: string, agentId: string): readonly SessionTask[] {
    const groups = taskGroupsOf(sessionId, agentId);
    let tasks = listsOfGroups.get(groups);
    if (tasks === undefined) listsOfGroups.set(groups, (tasks = groups.flat()));
    return tasks;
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
    const listKey = listKeyOf(sessionId, agentId);
    const places = new Map<string, Place>();
    placesByList.set(listKey, places);
    taskGroups.set(listKey, withTasks(NO_GROUPS, places, [...known, ...listed.values()]));
  }

  function upsertTasks(sessionId: string, agentId: string, changed: readonly SessionTask[]): void {
    const listKey = listKeyOf(sessionId, agentId);
    const places = placesByList.get(listKey) ?? new Map<string, Place>();
    const groups = taskGroupsOf(sessionId, agentId);
    const next = withTasks(groups, places, changed);
    if (next === groups) return;
    placesByList.set(listKey, places);
    taskGroups.set(listKey, next);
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
    for (const listKey of taskGroups.keys()) {
      if (!listKey.startsWith(listKeyOf(sessionId, ''))) continue;
      taskGroups.delete(listKey);
      placesByList.delete(listKey);
    }
  }

  function resetTasks(): void {
    queuedByList.clear();
    placesByList.clear();
    taskGroups.clear();
    pendingTaskCancellations.value = {};
    pendingTaskDetachments.value = {};
    pendingCancellationSessionById.clear();
    pendingDetachmentSessionById.clear();
    actionGenerationBySession.clear();
  }

  return {
    taskGroups,
    pendingTaskCancellations,
    pendingTaskDetachments,
    taskGroupsOf,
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
