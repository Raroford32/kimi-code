import { TaskControl } from '@moonshot-ai/core/task/control';
import type { AgentTaskLifecycleBridge } from '#/features/task/agent/taskLifecycle';
import type { SubagentTaskInfo } from '#/features/task/agent/types';

import type { AgentRunAttemptHandle, AgentRunSuspendedEvent } from './agentRunBatch';
import type { SessionSwarmRunResult, SessionSwarmTask } from './sessionSwarm';

type MemberProjection = {
  info: SubagentTaskInfo;
  control?: TaskControl;
};

export class SwarmMemberTasks {
  private readonly members = new Map<SessionSwarmTask, MemberProjection>();

  constructor(
    private readonly bridge: AgentTaskLifecycleBridge | undefined,
    members: readonly SessionSwarmTask[],
  ) {
    for (const member of members) {
      this.members.set(member, {
        info: {
          taskId: '',
          description: member.description,
          kind: 'agent',
          status: 'running',
          detached: member.runInBackground,
          startedAt: 0,
          endedAt: null,
          agentId: member.kind === 'resume' ? member.resumeAgentId : undefined,
          subagentType: member.profileName,
          parentToolCallId: member.parentToolCallId,
          model: member.kind === 'spawn' ? member.plan.model : undefined,
          thinkingEffort: member.kind === 'spawn' ? member.plan.thinking : undefined,
          swarmIndex: member.swarmIndex,
        },
      });
    }
  }

  started(member: SessionSwarmTask, handle: AgentRunAttemptHandle): void {
    const entry = this.members.get(member);
    if (entry === undefined || entry.control?.settled === true) return;
    const firstStart = entry.control === undefined;
    entry.info = {
      ...entry.info,
      taskId: firstStart ? handle.agentId : entry.info.taskId,
      agentId: handle.agentId,
      subagentType: handle.profileName,
      model: handle.model ?? entry.info.model,
      thinkingEffort: handle.thinkingEffort ?? entry.info.thinkingEffort,
      stateReason: undefined,
      retryAt: undefined,
      startedAt: firstStart ? Date.now() : entry.info.startedAt,
    };
    if (!firstStart) {
      this.bridge?.updated(entry.info);
      return;
    }
    const control = new TaskControl({
      taskId: handle.agentId,
      onStarted: () => this.bridge?.started(entry.info),
      onSettled: () => this.bridge?.terminated(entry.info),
    });
    entry.control = control;
    control.start();
  }

  suspended(event: AgentRunSuspendedEvent): void {
    const entry = this.members.get(event.task);
    if (entry?.control === undefined || entry.control.settled) return;
    entry.info = {
      ...entry.info,
      stateReason: event.reason,
      attempt: event.attempt ?? (entry.info.attempt ?? 1) + 1,
      retryAt: event.retryAt,
    };
    this.bridge?.updated(entry.info);
  }

  settled(result: SessionSwarmRunResult): void {
    const entry = this.members.get(result.task);
    if (entry === undefined || entry.control?.started !== true) return;
    entry.info = {
      ...entry.info,
      agentId: result.agentId ?? entry.info.agentId,
      status: statusOf(result),
      endedAt: Date.now(),
      stopReason: result.error,
      stateReason: undefined,
      attempt: undefined,
      retryAt: undefined,
      resultSummary: result.result,
    };
    entry.control.seal();
  }

  failAll(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    for (const member of this.members.keys()) {
      this.settled({ task: member, status: 'failed', error: message });
    }
  }
}

function statusOf(result: SessionSwarmRunResult): SubagentTaskInfo['status'] {
  switch (result.status) {
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'aborted':
      return 'killed';
  }
}
