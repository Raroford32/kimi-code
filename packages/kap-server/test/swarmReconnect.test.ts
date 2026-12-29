import { getLiveSessionById, IAgentLifecycleService } from '@moonshot-ai/agent-core-v2';
import type { AgentRunAttemptHandle } from '@moonshot-ai/agent-core-v2/features/swarm/session/agentRunBatch';
import type { SessionSwarmRunArgs, SessionSwarmRunResult } from '@moonshot-ai/agent-core-v2/features/swarm/session/sessionSwarm';
import { SessionSwarmService } from '@moonshot-ai/agent-core-v2/features/swarm/session/sessionSwarmService';
import { SwarmMemberTasks } from '@moonshot-ai/agent-core-v2/features/swarm/session/swarmMemberTask';
import { type AgentTaskLifecycleBridge, IAgentTaskLifecycleBridge } from '@moonshot-ai/agent-core-v2/features/task/agent/taskLifecycle';
import { deferred } from '@moonshot-ai/testkit/fixtures';
import type { KapSocket } from '@moonshot-ai/testkit/kap';
import { call, say } from '@moonshot-ai/testkit/model';
import { kapFixtures, type KapFixtures } from '@moonshot-ai/testkit/vitest';
import { expect, test as base, vi } from 'vitest';

import type { TaskState } from '../src/protocol/ws-task';
import { type RunningServer, startServer } from '../src/start';
import { PRODUCT_DEFAULT_READ_MODEL } from './helpers/readModel';

const test = base.extend<KapFixtures<RunningServer>>(kapFixtures({ startServer, env: PRODUCT_DEFAULT_READ_MODEL, verifyInvariants: true }));

type Fate = SessionSwarmRunResult['status'];
type Member = { phase: 'queued' | 'working' | 'suspended' | Fate; attempt: number };

const RETRY_AT = Date.UTC(2027, 0, 15, 8);
const REASON = 'Provider rate limit; subagent requeued for retry.';

class SteppedSwarm {
  readonly members: Member[];
  private readonly tasks: SwarmMemberTasks;
  private readonly results = new Map<number, SessionSwarmRunResult>();
  private readonly finished = deferred<readonly SessionSwarmRunResult[]>();

  constructor(private readonly args: SessionSwarmRunArgs, bridge: AgentTaskLifecycleBridge) {
    this.members = args.tasks.map(() => ({ phase: 'queued', attempt: 1 }));
    this.tasks = new SwarmMemberTasks(bridge, args.tasks);
    this.report();
  }

  get result(): Promise<readonly SessionSwarmRunResult[]> {
    return this.finished.promise;
  }

  run(index: number): void {
    this.members[index]!.phase = 'working';
    this.tasks.started(this.args.tasks[index]!, { agentId: `agent-${index}`, profileName: 'coder' } as AgentRunAttemptHandle);
    this.report();
  }

  suspend(index: number): void {
    const member = this.members[index]!;
    member.phase = 'suspended';
    member.attempt += 1;
    this.tasks.suspended({ task: this.args.tasks[index]!, agentId: `agent-${index}`, reason: REASON, attempt: member.attempt, retryAt: RETRY_AT });
    this.report();
  }

  end(index: number, status: Fate): void {
    this.members[index]!.phase = status;
    const outcome = status === 'completed' ? { result: `Report ${index}.` } : { error: `Ended as ${status}.` };
    const result = { task: this.args.tasks[index]!, agentId: `agent-${index}`, status, ...outcome };
    this.results.set(index, result);
    this.tasks.settled(result);
    this.report();
  }

  finish(): void {
    for (const result of this.results.values()) this.tasks.settled(result);
    this.finished.resolve(this.args.tasks.map((task, index) => this.results.get(index) ?? { task, status: 'aborted', state: 'not_started', error: 'Never started.' }));
  }

  counts(): Record<string, number> {
    const count = (phase: Member['phase']): number => this.members.filter((member) => member.phase === phase).length;
    return {
      total: this.members.length, queued: count('queued'), running: count('working'), suspended: count('suspended'),
      completed: count('completed'), failed: count('failed'), aborted: count('aborted'),
    };
  }

  private report(): void {
    this.args.onProgress?.(this.counts() as never);
  }
}

type TaskFrame = TaskState & { readonly type: 'task' };
type TaskListFrame = { readonly type: 'task.list'; readonly tasks: TaskState[]; readonly ended_members?: TaskState[] };

const taskFrames = (socket: KapSocket): (TaskFrame | TaskListFrame)[] =>
  socket.frames.filter(({ type }) => type === 'task' || type === 'task.list') as unknown as (TaskFrame | TaskListFrame)[];

function picture(socket: KapSocket): Record<string, unknown> {
  const tasks = new Map<string, unknown>();
  const put = ({ result_summary: _summary, ...state }: TaskState): void => { tasks.set(state.task_id, state); };
  for (const frame of taskFrames(socket)) {
    if (frame.type === 'task.list') {
      tasks.clear();
      [...frame.tasks, ...(frame.ended_members ?? [])].forEach(put);
      continue;
    }
    const { type: _type, session_id: _session, agent_id: _agent, event_created_at: _at, ...state } = frame as TaskFrame & Record<string, unknown>;
    put(state);
  }
  return Object.fromEntries([...tasks].toSorted(([one], [other]) => one.localeCompare(other)));
}

const expectedPicture = (swarm: SteppedSwarm): Record<string, unknown> => Object.fromEntries(swarm.members.flatMap(({ phase, attempt }, index) => {
  if (phase === 'queued') return [];
  const active = phase === 'working' || phase === 'suspended';
  return [[`agent-${index}`, expect.objectContaining({
    status: active ? 'running' : 'ended',
    swarm_index: index + 1,
    ...(active ? { phase, ...(attempt === 1 ? {} : { attempt }) } : { outcome: phase === 'aborted' ? 'killed' : phase }),
    ...(phase === 'suspended' ? { state_reason: REASON, retry_at: new Date(RETRY_AT).toISOString() } : {}),
  })]];
}));

test('a client that joins at any moment of a swarm ends up with the same picture as one that was there all the time', async ({ kap, model }) => {
  const started = deferred<SteppedSwarm>();
  const { id } = await kap.createSession({ agentConfig: { swarm_mode: true, permission_mode: 'yolo' } });
  const run = vi.spyOn(SessionSwarmService.prototype, 'run').mockImplementation((args) => {
    const caller = getLiveSessionById(kap.server.core.accessor, id)!.accessor.get(IAgentLifecycleService).handleOf(args.callerAgentId)!;
    const swarm = new SteppedSwarm(args as SessionSwarmRunArgs, caller.accessor.get(IAgentTaskLifecycleBridge));
    started.resolve(swarm);
    return swarm.result as never;
  });
  const join = async (): Promise<KapSocket> => {
    const socket = await kap.connect();
    await socket.subscribe(id);
    return socket;
  };
  const callOf = (socket: KapSocket) => socket.turns(id).at(-1)?.items.find(({ type }) => type === 'tool_call') as { status: string; fields?: Record<string, unknown>; output?: string } | undefined;

  try {
    const always = await join();
    model.script(call('AgentSwarm', { description: 'Check', prompt_template: 'Check {{item}}', items: ['a', 'b', 'c', 'd', 'e', 'f'] }), say('Done.'));
    await kap.prompt(id, 'Check everything.');
    const swarm = await started.promise;
    const steps: (() => void)[] = [
      () => swarm.run(0), () => swarm.run(1), () => swarm.suspend(1), () => swarm.run(2), () => swarm.end(0, 'completed'),
      () => swarm.suspend(2), () => swarm.run(1), () => swarm.run(3), () => swarm.suspend(3), () => swarm.end(1, 'completed'),
      () => swarm.run(2), () => swarm.suspend(2), () => swarm.run(3), () => swarm.end(3, 'failed'), () => swarm.end(2, 'aborted'), () => swarm.run(4),
    ];
    const late: KapSocket[] = [];
    for (const step of steps) {
      const joining = join();
      step();
      late.push(await joining, await join());
      await vi.waitFor(() => {
        for (const socket of [always, ...late]) {
          expect(picture(socket)).toEqual(expectedPicture(swarm));
          expect(callOf(socket)?.fields).toEqual({ 'swarm.progress': swarm.counts() });
        }
      }, { timeout: 10_000 });
      for (const socket of late) expect(picture(socket)).toEqual(picture(always));
    }

    swarm.end(4, 'completed');
    swarm.finish();
    await kap.waitIdle(id);
    const after = await join();
    await vi.waitFor(() => {
      for (const socket of [always, ...late, after]) expect(callOf(socket)).toMatchObject({ status: 'ended' });
    }, { timeout: 10_000 });
    for (const socket of [always, ...late]) {
      expect(picture(socket)).toEqual(picture(always));
      const ends = taskFrames(socket).flatMap((frame) => frame.type === 'task' && frame.status === 'ended' ? [frame.task_id] : []);
      expect(new Set(ends).size).toBe(ends.length);
    }
    expect(taskFrames(always).filter((frame) => frame.type === 'task' && frame.status === 'ended')).toHaveLength(5);
    expect(taskFrames(after)).toEqual([expect.objectContaining({ type: 'task.list', tasks: [] })]);
    expect(taskFrames(after)[0]).not.toHaveProperty('ended_members');
    expect(callOf(after)).not.toHaveProperty('fields');
    expect(callOf(after)!.output).toContain('<summary>completed: 3, failed: 1, aborted: 2</summary>');
    expect(taskFrames(late.at(-1)!)[0]).toHaveProperty('ended_members');
    expect((taskFrames(late.at(-1)!)[0] as TaskListFrame).ended_members!.every((member) => member.result_summary === undefined)).toBe(true);
  } finally {
    run.mockRestore();
  }
});
