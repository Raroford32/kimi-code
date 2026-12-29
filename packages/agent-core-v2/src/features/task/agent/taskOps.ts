/* oxlint-disable typescript-eslint/no-unsafe-declaration-merging -- Event2 class+payload-interface declaration merging is the sanctioned event-declaration idiom. */
import type { Draft } from 'immer';
import { z } from 'zod';

import { allowMissing } from '#/_base/utils/allowMissing';
import { AgentEvent2 } from '#/app/event/event2';
import { defineState, type DeepReadonly } from '#/state/state';

import type { AgentTaskInfo } from './types';

const TASKS_PER_CHUNK = 256;

/**
 * Every task the agent ever ran, in the order of their first start. Immer copies the map that a change belongs to, so
 * with a single map each start and end of a task would cost more the longer the session is.
 */
export interface TaskModelState {
  chunks: Map<string, AgentTaskInfo>[];
}

export function taskIn({ chunks }: DeepReadonly<TaskModelState>, taskId: string): AgentTaskInfo | undefined {
  return chunks.findLast((chunk) => chunk.has(taskId))?.get(taskId);
}

export function* tasksIn({ chunks }: DeepReadonly<TaskModelState>): IterableIterator<AgentTaskInfo> {
  for (const chunk of chunks) yield* chunk.values();
}

function putTask({ chunks }: Draft<TaskModelState>, info: AgentTaskInfo): void {
  const known = chunks.findLast((chunk) => chunk.has(info.taskId));
  if (known !== undefined) {
    known.set(info.taskId, info);
    return;
  }
  const newest = chunks.at(-1);
  if (newest !== undefined && newest.size < TASKS_PER_CHUNK) newest.set(info.taskId, info);
  else chunks.push(new Map([[info.taskId, info]]));
}

const taskStartedSchema = z.object({
  agentId: z.string(),
  info: allowMissing(z.custom<AgentTaskInfo>()),
});

export class TaskStarted extends AgentEvent2<z.infer<typeof taskStartedSchema>> {
  static override readonly type = 'task.started';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = taskStartedSchema;
}
export interface TaskStarted {
  readonly agentId: string;
  readonly info: AgentTaskInfo;
}

export interface TaskUpdatedPayload {
  readonly agentId: string;
  readonly info: AgentTaskInfo;
}

export class TaskUpdated extends AgentEvent2<TaskUpdatedPayload> {
  static override readonly type = 'task.updated';
  static override readonly observable = true;
}
export interface TaskUpdated extends TaskUpdatedPayload {}

const taskTerminatedSchema = z.object({
  agentId: z.string(),
  info: allowMissing(z.custom<AgentTaskInfo>()),
});

export class TaskTerminated extends AgentEvent2<z.infer<typeof taskTerminatedSchema>> {
  static override readonly type = 'task.terminated';
  static override readonly durable = true;
  static override readonly schema = taskTerminatedSchema;
}
export interface TaskTerminated {
  readonly agentId: string;
  readonly info: AgentTaskInfo;
}

export interface TaskTerminatedNoticePayload {
  readonly agentId: string;
  readonly info: AgentTaskInfo;
}

export class TaskTerminatedNotice extends AgentEvent2<TaskTerminatedNoticePayload> {
  static override readonly type = 'task.terminated';
  static override readonly observable = true;
}
export interface TaskTerminatedNotice extends TaskTerminatedNoticePayload {}

export const taskKey = defineState('task', (): TaskModelState => ({ chunks: [] })).replayable({
  schema: z.custom<TaskModelState>(),
})
  .on(TaskStarted, (s, e) => {
    putTask(s, e.info);
  })
  .on(TaskUpdated, (s, e) => {
    putTask(s, e.info);
  })
  .on(TaskTerminated, (s, e, ctx) => {
    putTask(s, e.info);
    if (e instanceof TaskTerminated) {
      ctx.emit(new TaskTerminatedNotice({ agentId: e.agentId, info: e.info }));
    }
  });
