import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionTask } from '../../../src/renderer/core/api';
import type { ConversationTurn } from '../../../src/renderer/core/conversation';
import { initClientApi, resetClientApi } from '../../../src/renderer/client/client/api';
import { resetKimiClientDeps, setKimiClientDeps } from '../../../src/renderer/client/client/deps';
import { setConversationHooks, useConversations } from '../../../src/renderer/client/composables/useConversations';
import { useSideChat } from '../../../src/renderer/client/composables/useSideChat';
import { useTaskViews } from '../../../src/renderer/client/composables/useTaskViews';
import { sessionRuntimeStore } from '../../../src/renderer/client/stores/sessionRuntime';
import { sessionsStore } from '../../../src/renderer/client/stores/sessions';
import { tasksStore } from '../../../src/renderer/client/stores/tasks';
import { createFakeKimiWebApi } from '../../../src/renderer/client/testing/fakeKimiWebApi';

const AT = '2026-01-01T00:00:00.000Z';
const SID = 's1';

function turnWithBash(taskId: string, command: string): ConversationTurn {
  return {
    turn_id: 't0',
    ordinal: 0,
    turn_number: 1,
    kind: 'agent',
    status: 'ended',
    outcome: 'completed',
    started_at: AT,
    steps: [],
    items: [
      { type: 'tool_call', item_id: 'call-1', status: 'ended', created_at: AT, name: 'Bash', input: { command }, task_id: taskId, started_at: AT },
    ],
  };
}

function turnWithAgents(calls: Array<{ id: string; name: string; input: Record<string, unknown> }>): ConversationTurn {
  return {
    ...turnWithBash('unused', 'true'),
    items: calls.map(({ id, name, input }) => ({
      type: 'tool_call' as const, item_id: id, status: 'running' as const, created_at: AT, name, input, started_at: AT,
    })),
  };
}

function subagent(taskId: string, extra: Partial<SessionTask> = {}): SessionTask {
  return { taskId, kind: 'subagent', state: 'running', detached: false, description: taskId, agentId: `agent-${taskId}`, startedAt: AT, ...extra };
}

const tasks: SessionTask[] = [
  { taskId: 'build', kind: 'shell', state: 'completed', detached: true, description: 'build', startedAt: AT, endedAt: '2026-01-01T00:00:05.000Z' },
  { taskId: 'btw', kind: 'subagent', state: 'running', detached: true, description: 'side question', agentId: 'agent-btw', startedAt: AT },
];

beforeEach(() => {
  initClientApi(createFakeKimiWebApi({}));
  setKimiClientDeps({ t: (key) => key });
  setConversationHooks({ connection: () => null });
});

afterEach(() => {
  vi.useRealTimers();
  sessionRuntimeStore().$resetSession(SID);
  useSideChat().clearSideChatForSession(SID);
  useConversations().mainConversations.forget(SID);
  tasksStore().resetTasks();
  sessionsStore().setActiveSessionId(undefined);
  setConversationHooks(null);
  resetClientApi();
  resetKimiClientDeps();
});

describe('useTaskViews', () => {
  it('lists the open session tasks with commands from its transcript and hides open side chat rows', () => {
    sessionsStore().setActiveSessionId(SID);
    const { mainConversations } = useConversations();
    mainConversations.activate(SID, 'main');
    mainConversations.handleFrame(SID, 'main', { type: 'turns', turns: [turnWithBash('build', 'pnpm build')], has_more: false });
    for (const task of tasks) tasksStore().upsertTasks(SID, 'main', [task]);
    useSideChat().restoreSideChatTarget(SID, { agentId: 'agent-btw', seq: 1 });
    const { activeAppTasks, tasks: rows, findBashCommandForTask } = useTaskViews();

    expect(activeAppTasks.value.map((task) => task.id)).toEqual(['build']);
    expect(rows.value).toMatchObject([{ id: 'build', kind: 'bash', state: 'done', meta: '$ pnpm build', durationMs: 5_000 }]);
    expect(findBashCommandForTask(activeAppTasks.value[0]!)).toBe('pnpm build');
    expect(useTaskViews()).toBe(useTaskViews());
  });

  it('tells what each subagent was asked, since when it works and how long it took', () => {
    sessionsStore().setActiveSessionId(SID);
    const { mainConversations } = useConversations();
    mainConversations.activate(SID, 'main');
    mainConversations.handleFrame(SID, 'main', {
      type: 'turns',
      turns: [turnWithAgents([
        { id: 'call-one', name: 'Agent', input: { prompt: 'Read the changelog' } },
        { id: 'call-swarm', name: 'AgentSwarm', input: { items: ['Check Windows', 'Check Linux'] } },
        { id: 'call-empty', name: 'AgentSwarm', input: { items: [] } },
      ])],
      has_more: false,
    });
    for (const task of [
      subagent('one', { parentToolCallId: 'call-one' }),
      subagent('linux', { parentToolCallId: 'call-swarm', swarmIndex: 2, state: 'completed', endedAt: '2026-01-01T00:01:10.000Z' }),
      subagent('windows', { parentToolCallId: 'call-swarm', swarmIndex: 1, state: 'failed', startedAt: undefined }),
      subagent('unknown', { parentToolCallId: 'call-empty', state: 'killed', startedAt: undefined }),
      subagent('loose'),
    ]) tasksStore().upsertTasks(SID, 'main', [task]);
    const { tasks: rows, swarmMembersByToolCallId } = useTaskViews();

    expect(rows.value.map(({ id, meta, state, startedAt, durationMs }) => ({ id, meta, state, startedAt, durationMs }))).toEqual([
      { id: 'one', meta: 'Read the changelog', state: 'run', startedAt: AT, durationMs: undefined },
      { id: 'linux', meta: 'Check Linux', state: 'done', startedAt: AT, durationMs: 70_000 },
      { id: 'windows', meta: 'Check Windows', state: 'fail', startedAt: undefined, durationMs: undefined },
      { id: 'unknown', meta: undefined, state: 'cancelled', startedAt: undefined, durationMs: undefined },
      { id: 'loose', meta: undefined, state: 'run', startedAt: AT, durationMs: undefined },
    ]);
    expect([...swarmMembersByToolCallId.value].map(([call, members]) => [call, members.map((member) => member.id)])).toEqual([
      ['call-one', ['one']],
      ['call-swarm', ['windows', 'linux']],
      ['call-empty', ['unknown']],
    ]);
  });

  it.each([
    {
      call: 'only new members',
      input: { items: ['Check Windows', 'Check Linux'] },
      members: [[1, 'agent-1'], [2, 'agent-2']],
      asked: ['Check Windows', 'Check Linux'],
    },
    {
      call: 'only resumed members',
      input: { resume_agent_ids: { 'agent-7': 'Finish the audit', 'agent-3': 'Fix the tests' } },
      members: [[1, 'agent-7'], [2, 'agent-3']],
      asked: ['Finish the audit', 'Fix the tests'],
    },
    {
      call: 'resumed members before new ones',
      input: { items: ['Check Windows', 'Check Linux'], resume_agent_ids: { 'agent-7': 'Finish the audit' } },
      members: [[1, 'agent-7'], [2, 'agent-8'], [3, 'agent-9']],
      asked: ['Finish the audit', 'Check Windows', 'Check Linux'],
    },
  ] as const)('shows every swarm member its own task in a call with $call', ({ input, members, asked }) => {
    sessionsStore().setActiveSessionId(SID);
    const { mainConversations } = useConversations();
    mainConversations.activate(SID, 'main');
    mainConversations.handleFrame(SID, 'main', { type: 'turns', turns: [turnWithAgents([{ id: 'call-swarm', name: 'AgentSwarm', input }])], has_more: false });
    for (const [swarmIndex, agentId] of members) {
      tasksStore().upsertTasks(SID, 'main', [subagent(agentId, { agentId, parentToolCallId: 'call-swarm', swarmIndex })]);
    }
    expect(useTaskViews().tasks.value.map((row) => row.meta)).toEqual(asked);
  });

  it('rebuilds only what a changed member touches: its own row and the list of its own swarm', () => {
    sessionsStore().setActiveSessionId(SID);
    const member = (call: string, index: number, extra: Partial<SessionTask> = {}) =>
      subagent(`${call}-${index}`, { parentToolCallId: call, swarmIndex: index, ...extra });
    tasksStore().upsertTasks(SID, 'main', [
      ...Array.from({ length: 500 }, (_, i) => member('finished', i + 1, { state: 'completed', endedAt: AT })),
      ...Array.from({ length: 500 }, (_, i) => member('running', i + 1)),
    ]);
    const { activeAppTasks, tasks: rows, swarmMembersByToolCallId } = useTaskViews();
    const before = { tasks: activeAppTasks.value, rows: rows.value, swarms: swarmMembersByToolCallId.value };

    tasksStore().upsertTasks(SID, 'main', [member('running', 7, { state: 'completed', endedAt: AT })]);
    const changed = <T extends { id: string }>(next: readonly T[], previous: readonly T[]) => next.filter((row, i) => row !== previous[i]).map((row) => row.id);
    expect(changed(activeAppTasks.value, before.tasks)).toEqual(['running-7']);
    expect(changed(rows.value, before.rows)).toEqual(['running-7']);
    expect(changed(swarmMembersByToolCallId.value.get('running')!, before.swarms.get('running')!)).toEqual(['running-7']);
    expect(swarmMembersByToolCallId.value.get('finished')).toBe(before.swarms.get('finished'));
  });

  it('does not look at the members of earlier swarms when one of the current swarm changes, however many there were', () => {
    sessionsStore().setActiveSessionId(SID);
    let reads = 0;
    const counted = (task: SessionTask): SessionTask => new Proxy(task, { get: (target, key) => { reads += 1; return Reflect.get(target, key) as unknown; } });
    const member = (call: string, index: number, extra: Partial<SessionTask> = {}) => subagent(`${call}-${index}`, { parentToolCallId: call, swarmIndex: index, ...extra });
    const earlier = Array.from({ length: 20 }, (_, step) => Array.from({ length: 50 }, (_unused, i) => counted(member(`step-${step}`, i + 1, { state: 'completed', endedAt: AT }))));
    tasksStore().upsertTasks(SID, 'main', [subagent('loose'), ...earlier.flat(), member('current', 1), member('current', 2)]);
    const { tasks: rows, taskLookup, swarms, swarmMembersByToolCallId } = useTaskViews();
    const views = () => [rows.value.length, swarms.value.length, swarmMembersByToolCallId.value.size, taskLookup.value.byId.get('agent-step-3-7')?.id, taskLookup.value.byId.get('agent-current-2')?.state];
    expect(views()).toEqual([1003, 21, 21, 'step-3-7', 'run']);

    reads = 0;
    tasksStore().upsertTasks(SID, 'main', [member('current', 2, { state: 'completed', endedAt: AT })]);
    expect(views()).toEqual([1003, 21, 21, 'step-3-7', 'done']);
    expect(reads).toBe(0);
  });

  it('shows the changed task of a finished swarm when its call becomes known later', () => {
    sessionsStore().setActiveSessionId(SID);
    const { mainConversations } = useConversations();
    mainConversations.activate(SID, 'main');
    tasksStore().upsertTasks(SID, 'main', [1, 2].map((index) => subagent(`agent-${index}`, { parentToolCallId: 'call-swarm', swarmIndex: index, state: 'completed', endedAt: AT })));
    const { tasks: rows } = useTaskViews();
    expect(rows.value.map((row) => row.meta)).toEqual([undefined, undefined]);
    mainConversations.handleFrame(SID, 'main', { type: 'turns', turns: [turnWithAgents([{ id: 'call-swarm', name: 'AgentSwarm', input: { items: ['Check Windows', 'Check Linux'] } }])], has_more: false });
    expect(rows.value.map((row) => row.meta)).toEqual(['Check Windows', 'Check Linux']);
  });

  it('does not rebuild any row while time passes', async () => {
    vi.useFakeTimers();
    sessionsStore().setActiveSessionId(SID);
    tasksStore().upsertTasks(SID, 'main', [subagent('one'), subagent('two', { state: 'completed', endedAt: AT })]);
    const { tasks: rows } = useTaskViews();
    const before = rows.value;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(rows.value).toBe(before);
  });

  it('finds the newest task of an agent, the task of a call and the calls that can move to the background', () => {
    sessionsStore().setActiveSessionId(SID);
    tasksStore().upsertTasks(SID, 'main', [
      subagent('one', { agentId: 'agent-1', parentToolCallId: 'call-agent', state: 'completed', endedAt: AT }),
      subagent('loose', { agentId: 'agent-2' }),
      subagent('one', { agentId: 'agent-1', parentToolCallId: 'call-swarm', swarmIndex: 1 }),
      { taskId: 'build', kind: 'shell', state: 'running', detached: true, parentToolCallId: 'call-bash' },
    ]);
    const { byId, byCall, detachableCalls, withoutCall, agentsWithoutCall } = useTaskViews().taskLookup.value;
    expect(byId.get('agent-1')?.parentToolCallId).toBe('call-swarm');
    expect(byCall.get('call-agent')?.state).toBe('done');
    expect(['call-agent', 'call-swarm', 'call-bash'].filter((call) => detachableCalls.has(call))).toEqual(['call-swarm']);
    expect(withoutCall.get('agent-2')?.id).toBe('loose');
    expect(agentsWithoutCall).toEqual(['agent-2']);
  });

  it('lists running subagents before the conversation that started them has been read', () => {
    sessionsStore().setActiveSessionId(SID);
    tasksStore().upsertTasks(SID, 'main', [subagent('early', { parentToolCallId: 'call-one' })]);
    expect(useTaskViews().tasks.value).toMatchObject([{ id: 'early', name: 'early', state: 'run', meta: undefined }]);
  });

  it('numbers background subagents in the order they started and keeps the number for later ones', () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:02:05.000Z') });
    sessionsStore().setActiveSessionId(SID);
    const { tasks: rows } = useTaskViews();
    const numbers = () => Object.fromEntries(rows.value.map((row) => [row.id, row.swarmIndex]));
    tasksStore().upsertTasks(SID, 'main', [subagent('second', { detached: true, startedAt: '2026-01-01T00:00:30.000Z' })]);
    tasksStore().upsertTasks(SID, 'main', [subagent('first', { detached: true, startedAt: '2026-01-01T00:00:10.000Z' })]);
    tasksStore().upsertTasks(SID, 'main', [subagent('inline')]);
    expect(numbers()).toEqual({ first: 0, second: 1, inline: undefined });

    tasksStore().upsertTasks(SID, 'main', [subagent('earlier-but-late-news', { detached: true, startedAt: '2026-01-01T00:00:05.000Z' })]);
    expect(numbers()).toEqual({ first: 0, second: 1, inline: undefined, 'earlier-but-late-news': 2 });
  });
});
