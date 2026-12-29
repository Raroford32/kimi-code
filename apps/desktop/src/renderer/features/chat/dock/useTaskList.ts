import { inject, toValue, type MaybeRefOrGetter } from 'vue';
import type { TaskItem } from '../../../core/client/types';
import { panelApiKey } from '../../../client/panel';
import { ModelDisplayKey, SubagentEffortKey } from '../../../client/contracts';
import { useSecondClock } from '../../../core/composables';
import { formatDuration } from '../../../core/lib';

export interface TaskListProps {
  tasks: TaskItem[];
  cancellingTaskIds?: Record<string, true>;
}

export interface TaskListEmits {
  cancel: [taskId: string];
}

export function useTaskList(props: TaskListProps, t: (key: string) => string, locale: MaybeRefOrGetter<string> = 'en') {
  const panelApi = inject(panelApiKey, undefined);
  const modelDisplay = inject(ModelDisplayKey, undefined);
  const subagentEffort = inject(SubagentEffortKey, undefined);

  function taskKey(task: TaskItem): string {
    return `${task.parentToolCallId ?? ''} ${task.id}`;
  }

  function isCancelling(task: TaskItem): boolean {
    return props.cancellingTaskIds?.[task.id] === true;
  }

  function stateLabel(state: string): string {
    if (state === 'done') return t('tasks.stateDone');
    if (state === 'fail') return t('tasks.stateFail');
    if (state === 'cancelled') return t('tasks.stateCancelled');
    return t('tasks.running');
  }

  const now = useSecondClock(() => props.tasks.some((task) => task.state === 'run'));

  function durationLabel(task: TaskItem): string {
    const ms = task.state === 'run' && task.startedAt ? now.value - Date.parse(task.startedAt) : task.durationMs;
    return ms === undefined ? '' : formatDuration(ms, toValue(locale));
  }

  return { panelApi, modelDisplay, subagentEffort, taskKey, isCancelling, stateLabel, durationLabel };
}
