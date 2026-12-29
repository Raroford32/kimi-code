import { computed } from 'vue';
import { keepUnchanged, type AppTask } from '../../core/api';
import {
  buildSwarmGroups,
  inSwarmOrder,
  memoByList,
  sessionTasksToAppTasks,
  swarmMembersByToolCall,
  swarmMemberTask,
  swarmRosterOf,
  type SwarmGroup,
  type SwarmMember,
  type SwarmRoster,
} from '../../core/client';
import type { TaskItem, TaskState } from '../../core/client/types';
import { sessionRuntimeStore } from '../stores/sessionRuntime';
import { sessionsStore } from '../stores/sessions';
import { tasksStore } from '../stores/tasks';
import { useMainConversation } from './useMainConversation';
import { useSideChat } from './useSideChat';

const TASK_STATES: Record<AppTask['status'], TaskState> = {
  running: 'run',
  completed: 'done',
  failed: 'fail',
  cancelled: 'cancelled',
  ended: 'done',
};

export interface TaskLookup {
  readonly byId: Pick<ReadonlyMap<string, TaskItem>, 'get'>;
  readonly byCall: Pick<ReadonlyMap<string, TaskItem>, 'get'>;
  readonly detachableCalls: Pick<ReadonlySet<string>, 'has'>;
  readonly withoutCall: Pick<ReadonlyMap<string, TaskItem>, 'get'>;
  readonly agentsWithoutCall: readonly string[];
}

interface GroupLookup {
  readonly byId: ReadonlyMap<string, TaskItem>;
  readonly byCall: ReadonlyMap<string, TaskItem>;
  readonly detachableCalls: ReadonlySet<string>;
  readonly withoutCall: ReadonlyMap<string, TaskItem>;
  readonly agentsWithoutCall: readonly string[];
}

const lookupIn = memoByList((tasks: readonly TaskItem[]): GroupLookup => {
  const byId = new Map<string, TaskItem>();
  const byCall = new Map<string, TaskItem>();
  const detachableCalls = new Set<string>();
  const withoutCall = new Map<string, TaskItem>();
  const agentsWithoutCall: string[] = [];
  for (const task of tasks) {
    const call = task.parentToolCallId;
    if (call === undefined && task.kind === 'subagent' && task.agentId) agentsWithoutCall.push(task.agentId);
    for (const id of [task.id, task.agentId]) {
      if (id === undefined) continue;
      byId.set(id, task);
      if (call === undefined) withoutCall.set(id, task);
    }
    if (call === undefined) continue;
    if (!byCall.has(call)) byCall.set(call, task);
    if (task.state === 'run' && task.runInBackground !== true) detachableCalls.add(call);
  }
  return { byId, byCall, detachableCalls, withoutCall, agentsWithoutCall };
});

function joinLookups(lookups: readonly GroupLookup[]): TaskLookup {
  return {
    byId: { get: (id) => lookups.findLast(({ byId }) => byId.has(id))?.byId.get(id) },
    byCall: { get: (call) => lookups.find(({ byCall }) => byCall.has(call))?.byCall.get(call) },
    detachableCalls: { has: (call) => lookups.some(({ detachableCalls }) => detachableCalls.has(call)) },
    withoutCall: { get: (id) => lookups.findLast(({ withoutCall }) => withoutCall.has(id))?.withoutCall.get(id) },
    agentsWithoutCall: lookups.flatMap(({ agentsWithoutCall }) => agentsWithoutCall),
  };
}

const swarmGroupsIn = memoByList((tasks: readonly AppTask[]) => buildSwarmGroups(tasks));
const swarmMembersIn = memoByList((tasks: readonly AppTask[]) => swarmMembersByToolCall(tasks));

function isSubagentCard(task: AppTask): boolean {
  return task.kind === 'subagent' && task.runInBackground === true;
}

function swarmCallOf([task]: readonly AppTask[]): string | undefined {
  return task?.swarmIndex === undefined ? undefined : task.parentToolCallId;
}

function createTaskViews() {
  const { activeMainConversation } = useMainConversation();
  const { sideChatTargetBySession, isClosedSideChatAgent } = useSideChat();

  const bashCommandIndex = computed<Map<string, string>>(() => {
    const conversation = activeMainConversation();
    const index = new Map<string, string>();
    if (conversation === null) return index;
    for (const turn of conversation.view.turns) {
      for (const item of turn.items) {
        if (item.type !== 'tool_call' || (item.name !== 'Bash' && item.name !== 'bash')) continue;
        const input = item.input as { command?: unknown } | undefined;
        if (typeof input?.command !== 'string') continue;
        if (item.task_id !== undefined) index.set(item.task_id, input.command);
      }
    }
    return index;
  });

  function findBashCommandForTask(task: AppTask): string | undefined {
    return bashCommandIndex.value.get(task.id);
  }

  const agentPromptIndex = computed<Map<string, string | SwarmRoster>>(() => {
    const conversation = activeMainConversation();
    const index = new Map<string, string | SwarmRoster>();
    if (conversation === null) return index;
    for (const turn of conversation.view.turns) {
      for (const item of turn.items) {
        if (item.type !== 'tool_call' || index.has(item.item_id)) continue;
        const input = item.input as { prompt?: unknown } | undefined;
        if (typeof input?.prompt === 'string' && input.prompt) {
          index.set(item.item_id, input.prompt);
          continue;
        }
        const roster = swarmRosterOf(input);
        if (roster.slots.length > 0) index.set(item.item_id, roster);
      }
    }
    return index;
  });

  function findSubagentPromptForTask(task: AppTask): string | undefined {
    if (!task.parentToolCallId) return undefined;
    const entry = agentPromptIndex.value.get(task.parentToolCallId);
    return typeof entry === 'object' ? swarmMemberTask(entry, task) : entry;
  }

  const taskItems = new WeakMap<AppTask, TaskItem>();

  function toUiTask(task: AppTask, swarmIndex: number | undefined): TaskItem {
    const command = task.command ?? findBashCommandForTask(task);
    const meta =
      task.kind === 'bash' && command
        ? `$ ${command}`
        : task.kind === 'subagent'
          ? (findSubagentPromptForTask(task) ?? task.subagentType)
          : undefined;
    const known = taskItems.get(task);
    if (known !== undefined && known.meta === meta && known.swarmIndex === swarmIndex) return known;

    const item: TaskItem = {
      id: task.id,
      agentId: task.agentId,
      name: task.description,
      kind: task.kind,
      state: TASK_STATES[task.status],
      startedAt: task.startedAt,
      durationMs: task.completedAt && task.startedAt ? Date.parse(task.completedAt) - Date.parse(task.startedAt) : undefined,
      meta,
      output: task.outputLines && task.outputLines.length > 0 ? task.outputLines : undefined,
      runInBackground: task.runInBackground,
      parentToolCallId: task.parentToolCallId,
      swarmIndex,
      completedAt: task.completedAt,
      createdAt: task.createdAt,
      model: task.model,
      thinkingEffort: task.thinkingEffort,
    };
    taskItems.set(task, item);
    return item;
  }

  function subagentCardSerials(sessionId: string, tasks: readonly AppTask[]): ReadonlyMap<string, number> {
    const runtime = sessionRuntimeStore().runtimeFor(sessionId);
    const serials = (runtime.subagentCardSerials ??= new Map());
    const unnumbered = tasks
      .filter((task) => isSubagentCard(task) && !serials.has(task.agentId ?? task.id))
      .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
    let next = serials.size === 0 ? 0 : Math.max(...serials.values()) + 1;
    for (const task of unnumbered) serials.set(task.agentId ?? task.id, next++);
    return serials;
  }

  const appTaskGroups = computed<readonly (readonly AppTask[])[]>(() => {
    const sid = sessionsStore().activeSessionId;
    if (!sid) return [];
    const hiddenBtwAgentIds = new Set(
      (sideChatTargetBySession.value[sid] ?? []).map((target) => target.agentId),
    );
    const hidesBtwRow = (agentId: string | undefined): boolean =>
      agentId !== undefined &&
      (hiddenBtwAgentIds.has(agentId) || isClosedSideChatAgent(sid, agentId));
    return tasksStore().taskGroupsOf(sid, 'main').map((group) => {
      const all = sessionTasksToAppTasks(group, sid);
      if (swarmCallOf(all) !== undefined) return all;
      const shown = all.filter((task) => !hidesBtwRow(task.agentId ?? task.id));
      return shown.length === all.length ? all : shown;
    });
  });

  const activeAppTasks = computed<AppTask[]>(() => appTaskGroups.value.flat());

  const swarmItems = new WeakMap<readonly AppTask[], { readonly prompt: string | SwarmRoster | undefined; readonly items: readonly TaskItem[] }>();

  const taskItemGroups = computed<readonly (readonly TaskItem[])[]>(() => {
    const sid = sessionsStore().activeSessionId;
    const serials = sid ? subagentCardSerials(sid, activeAppTasks.value) : undefined;
    const itemsOf = (group: readonly AppTask[]): readonly TaskItem[] => group.map((task) =>
      toUiTask(task, isSubagentCard(task) ? serials?.get(task.agentId ?? task.id) : task.swarmIndex),
    );
    return appTaskGroups.value.map((group) => {
      const call = swarmCallOf(group);
      if (call === undefined) return itemsOf(group);
      const prompt = agentPromptIndex.value.get(call);
      let known = swarmItems.get(group);
      if (known === undefined || known.prompt !== prompt) swarmItems.set(group, (known = { prompt, items: itemsOf(group) }));
      return known.items;
    });
  });

  const tasks = computed<TaskItem[]>((previous) => keepUnchanged(previous, taskItemGroups.value.flat()));

  const taskLookup = computed<TaskLookup>(() => joinLookups(taskItemGroups.value.map(lookupIn)));

  const swarms = computed<SwarmGroup[]>(() => appTaskGroups.value.flatMap(swarmGroupsIn));
  const swarmMembersByToolCallId = computed<ReadonlyMap<string, SwarmMember[]>>((previous) => {
    const byCall = new Map<string, SwarmMember[]>();
    for (const [call, members] of appTaskGroups.value.flatMap((group) => [...swarmMembersIn(group)])) {
      const others = byCall.get(call);
      byCall.set(call, others === undefined ? members : inSwarmOrder([...others, ...members]));
    }
    for (const [call, members] of byCall) byCall.set(call, keepUnchanged(previous?.get(call), members));
    return byCall;
  });

  return {
    activeAppTasks,
    tasks,
    taskLookup,
    swarms,
    swarmMembersByToolCallId,
    findBashCommandForTask,
  };
}

let sharedTaskViews: ReturnType<typeof createTaskViews> | undefined;

export function useTaskViews() {
  sharedTaskViews ??= createTaskViews();
  return sharedTaskViews;
}
