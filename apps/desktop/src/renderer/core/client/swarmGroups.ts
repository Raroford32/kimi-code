import { keepUnchanged } from '../api/daemon/sliceEquality';
import type { AppSubagentPhase, AppTask } from '../api/types';

export interface SwarmMember {
  id: string;
  agentId?: string;
  name: string;
  subagentType?: string;
  model?: string;
  thinkingEffort?: string;
  phase: AppSubagentPhase;
  outputLines?: string[];
  text?: string;
  suspendedReason?: string;
  attempt?: number;
  retryAt?: string;
  swarmIndex: number;
}

export interface SwarmGroup {
  id: string;
  members: SwarmMember[];
  counts: Record<AppSubagentPhase, number>;
}

const SETTLED_PHASES = ['completed', 'failed', 'cancelled', 'ended'] as const satisfies readonly AppSubagentPhase[];

export function phaseForTask(task: AppTask): AppSubagentPhase {
  if (task.status === 'completed') return 'completed';
  if (task.status === 'failed') return 'failed';
  if (task.status === 'cancelled') return 'cancelled';
  if (task.status === 'ended') return 'ended';
  if (task.subagentPhase) return task.subagentPhase;
  return 'working';
}

const swarmMembers = new WeakMap<AppTask, SwarmMember>();

function toSwarmMember(task: AppTask): SwarmMember {
  let member = swarmMembers.get(task);
  if (member === undefined) {
    member = {
      id: task.id,
      agentId: task.agentId,
      name: task.description,
      subagentType: task.subagentType,
      model: task.model,
      thinkingEffort: task.thinkingEffort,
      phase: phaseForTask(task),
      outputLines: task.outputLines,
      text: task.text,
      suspendedReason: task.suspendedReason,
      attempt: task.attempt,
      retryAt: task.retryAt,
      swarmIndex: task.swarmIndex ?? Number.MAX_SAFE_INTEGER,
    };
    swarmMembers.set(task, member);
  }
  return member;
}

export function inSwarmOrder(members: readonly SwarmMember[]): SwarmMember[] {
  return members.toSorted((a, b) => a.swarmIndex - b.swarmIndex || a.id.localeCompare(b.id));
}

function emptyCounts(): Record<AppSubagentPhase, number> {
  return {
    queued: 0,
    working: 0,
    suspended: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    ended: 0,
  };
}

export function buildSwarmGroups(tasks: readonly AppTask[]): SwarmGroup[] {
  const buckets = new Map<string, SwarmMember[]>();

  for (const task of tasks) {
    if (task.kind !== 'subagent' || task.swarmIndex === undefined) continue;
    const key = task.parentToolCallId ?? 'swarm';
    const list = buckets.get(key) ?? [];
    list.push(toSwarmMember(task));
    buckets.set(key, list);
  }

  return [...buckets.entries()]
    .map(([id, members]) => {
      const sorted = inSwarmOrder(members);
      const counts = emptyCounts();
      for (const member of sorted) counts[member.phase]++;
      return { id, members: sorted, counts };
    })
    .filter((group) => group.members.length > 1)
    .toSorted((a, b) => {
      const ai = a.members.at(0)?.swarmIndex ?? 0;
      const bi = b.members.at(0)?.swarmIndex ?? 0;
      if (ai !== bi) return ai - bi;
      return a.id.localeCompare(b.id);
    });
}

export function countSwarmMembers(groups: readonly SwarmGroup[]): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const group of groups) {
    total += group.members.length;
    for (const phase of SETTLED_PHASES) done += group.counts[phase];
  }
  return { done, total };
}

export function swarmMembersByToolCall(
  tasks: readonly AppTask[],
  previous?: ReadonlyMap<string, SwarmMember[]>,
): ReadonlyMap<string, SwarmMember[]> {
  const buckets = new Map<string, SwarmMember[]>();
  for (const task of tasks) {
    if (task.kind !== 'subagent' || !task.parentToolCallId) continue;
    const list = buckets.get(task.parentToolCallId);
    if (list === undefined) buckets.set(task.parentToolCallId, [toSwarmMember(task)]);
    else list.push(toSwarmMember(task));
  }
  for (const [key, members] of buckets) buckets.set(key, keepUnchanged(previous?.get(key), inSwarmOrder(members)));
  return buckets;
}
