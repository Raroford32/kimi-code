import type { AppSubagentPhase, AppTask, AppTaskStatus, SessionTask } from '../api/types';

export function isSwarmMemberTask(task: SessionTask): boolean {
  return task.kind === 'subagent' && task.parentToolCallId !== undefined && task.swarmIndex !== undefined;
}

export function sessionTaskKey(task: SessionTask): string {
  return isSwarmMemberTask(task) ? `${task.parentToolCallId}\0${task.taskId}` : task.taskId;
}

export function endedWithoutOutcome(task: SessionTask): SessionTask {
  return { ...task, state: 'ended', phase: undefined, stateReason: undefined, attempt: undefined, retryAt: undefined };
}

function toAppTaskStatus(state: SessionTask['state']): AppTaskStatus {
  switch (state) {
    case 'running':
    case 'completed':
    case 'ended':
      return state;
    case 'killed':
      return 'cancelled';
    case 'failed':
    case 'timed_out':
    case 'lost':
      return 'failed';
    default: {
      const unknown: never = state;
      return unknown;
    }
  }
}

function toSubagentPhase(task: SessionTask, status: AppTaskStatus): AppSubagentPhase {
  if (status === 'running') return task.phase === 'suspended' ? 'suspended' : 'working';
  return status;
}

function toAppTaskKind(kind: SessionTask['kind']): AppTask['kind'] {
  if (kind === 'subagent') return 'subagent';
  if (kind === 'shell') return 'bash';
  return 'tool';
}

const appTasks = new WeakMap<SessionTask, AppTask>();
const appTaskLists = new WeakMap<readonly SessionTask[], { readonly sessionId: string; readonly tasks: readonly AppTask[] }>();

function toAppTask(task: SessionTask, sessionId: string): AppTask {
  const status = toAppTaskStatus(task.state);
  return {
    id: task.taskId,
    agentId: task.agentId,
    sessionId,
    kind: toAppTaskKind(task.kind),
    description: task.description ?? '',
    status,
    command: task.command,
    createdAt: task.startedAt ?? '',
    startedAt: task.startedAt,
    completedAt: task.endedAt,
    text: task.resultSummary ?? (task.kind === 'subagent' ? task.error : undefined),
    subagentPhase: task.kind === 'subagent' ? toSubagentPhase(task, status) : undefined,
    suspendedReason: status === 'running' ? task.stateReason : undefined,
    attempt: status === 'running' ? task.attempt : undefined,
    retryAt: status === 'running' ? task.retryAt : undefined,
    model: task.model,
    thinkingEffort: task.thinkingEffort,
    runInBackground: task.detached,
    parentToolCallId: task.parentToolCallId,
    swarmIndex: task.swarmIndex,
  };
}

export function sessionTasksToAppTasks(tasks: readonly SessionTask[], sessionId: string): readonly AppTask[] {
  let list = appTaskLists.get(tasks);
  if (list?.sessionId !== sessionId) {
    list = { sessionId, tasks: tasks.map((task) => {
      let row = appTasks.get(task);
      if (row?.sessionId !== sessionId) appTasks.set(task, (row = toAppTask(task, sessionId)));
      return row;
    }) };
    appTaskLists.set(tasks, list);
  }
  return list.tasks;
}

const SUBAGENT_NAME_MAX_LENGTH = 40;

export function subagentDisplayName(tasks: readonly SessionTask[], agentId: string): string {
  const own = tasks.filter((task) => task.kind === 'subagent' && task.agentId === agentId);
  const description = (own.find((task) => task.state === 'running') ?? own.at(-1))?.description?.trim();
  if (description === undefined || description === '') return agentId;
  const chars = Array.from(description);
  if (chars.length <= SUBAGENT_NAME_MAX_LENGTH) return description;
  return `${chars.slice(0, SUBAGENT_NAME_MAX_LENGTH - 1).join('').trimEnd()}…`;
}
