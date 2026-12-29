import { describe, expect, it } from 'vitest';
import type { AppSubagentPhase } from '../../../src/renderer/core/api/types';
import type { SwarmCardInput, SwarmMember } from '../../../src/renderer/core/client';
import { parseSwarmResult, type SwarmResult } from '../../../src/renderer/core/lib';
import { buildSwarmCardRows, createSwarmCardRows, swarmCardCounts, swarmMemberActivity, swarmRosterOf } from '../../../src/renderer/core/client';

function member(
  id: string,
  name: string,
  opts: {
    phase?: AppSubagentPhase;
    text?: string;
    outputLines?: string[];
    suspendedReason?: string;
    subagentType?: string;
  } = {},
): SwarmMember {
  return {
    id,
    agentId: id,
    name,
    phase: opts.phase ?? 'working',
    text: opts.text,
    outputLines: opts.outputLines,
    suspendedReason: opts.suspendedReason,
    subagentType: opts.subagentType,
    swarmIndex: 0,
  };
}

function result(subagents: SwarmResult['subagents']): SwarmResult {
  return {
    summary: `${subagents.length}`,
    completed: subagents.filter((s) => s.outcome === 'completed').length,
    failed: subagents.filter((s) => s.outcome === 'failed').length,
    aborted: subagents.filter((s) => s.outcome === 'aborted').length,
    total: subagents.length,
    subagents,
  };
}

function rowsOf(members: SwarmMember[], current: SwarmResult | null) {
  return buildSwarmCardRows({ members, result: current, roster: swarmRosterOf({}), running: current === null });
}

describe('swarmMemberActivity', () => {
  it('prefers streamed subagent text over outputLines', () => {
    const m = member('a', '子任务', {
      text: 'line 1\nline 2',
      outputLines: ['tool call output'],
    });
    expect(swarmMemberActivity(m)).toBe('line 2');
  });

  it('falls back to the last outputLines entry when no text is streaming', () => {
    const m = member('a', '子任务', { outputLines: ['one', 'two'] });
    expect(swarmMemberActivity(m)).toBe('two');
  });
});

describe('buildSwarmCardRows', () => {
  it('builds rows from live members when no parsed result exists', () => {
    const rows = rowsOf(
      [member('a', '子任务 A', { text: 'streaming' })],
      null,
    );
    expect(rows).toEqual([{
      id: 'a',
      number: 1,
      agentId: 'a',
      taskId: 'a',
      name: '子任务 A',
      activity: 'streaming',
      detail: 'streaming',
      phase: 'working',
    }]);
  });

  it('strips a trailing agent-type suffix from member names', () => {
    const rows = rowsOf(
      [
        member('a', '审查模块 #3 (explore)', { subagentType: 'explore' }),
        member('b', '审查模块 #4 (explore)', { subagentType: 'explore' }),
        member('c', '审查模块 #5 (custom)', { subagentType: 'explore' }),
      ],
      null,
    );
    expect(rows.map((r) => r.name)).toEqual(['审查模块 #3', '审查模块 #4', '审查模块 #5 (custom)']);
  });

  it('keeps per-row type suffixes when members have mixed agent types', () => {
    const rows = rowsOf(
      [
        member('a', '审查模块 #3 (explore)', { subagentType: 'explore' }),
        member('b', '审查模块 #4 (custom)', { subagentType: 'custom' }),
      ],
      null,
    );
    expect(rows.map((r) => r.name)).toEqual(['审查模块 #3 (explore)', '审查模块 #4 (custom)']);
  });

  it('keeps a member without an agent id readable without treating its task id as an agent id', () => {
    const taskMember = member('task-1', '后台子任务', {
      phase: 'completed',
      text: 'saved output',
    });
    taskMember.agentId = undefined;

    expect(rowsOf([taskMember], null)).toEqual([{
      id: 'task-1',
      number: 1,
      agentId: undefined,
      taskId: 'task-1',
      name: '后台子任务',
      activity: 'saved output',
      detail: 'saved output',
      phase: 'completed',
    }]);
  });

  it('carries a suspended member\'s reason on its row', () => {
    const rows = rowsOf(
      [member('a1', 'A', { phase: 'suspended', suspendedReason: 'Waiting for approval' }), member('a2', 'B')],
      null,
    );
    expect(rows.map((r) => r.suspendedReason)).toEqual(['Waiting for approval', undefined]);
  });

  it('keeps the task id on member rows but not on result-only rows', () => {
    const live = member('task-2', 'A', { phase: 'queued' });
    live.agentId = undefined;
    const rows = rowsOf(
      [live],
      result([
        { item: 'A', outcome: 'completed', state: 'finished', body: 'done' },
        { item: 'Z', outcome: 'aborted', state: 'not_started', body: '' },
      ]),
    );
    expect(rows.map((r) => [r.name, r.taskId])).toEqual([['A', 'task-2'], ['Z', undefined]]);
  });

  it('builds rows from result subagents when no members are present', () => {
    const rows = rowsOf(
      [],
      result([
        { outcome: 'completed', item: 'A', body: 'A body' },
        { outcome: 'failed', item: 'B', body: 'B body' },
      ]),
    );
    expect(rows.map((r) => r.name)).toEqual(['A', 'B']);
    expect(rows.map((r) => r.phase)).toEqual(['completed', 'failed']);
    expect(rows.map((r) => r.agentId)).toEqual([undefined, undefined]);
  });

  it('appends result-only aborted not_started rows on top of live members', () => {
    const rows = rowsOf(
      [
        member('a1', '子任务 A', { phase: 'completed' }),
        member('a2', '子任务 B', { phase: 'working' }),
      ],
      result([
        { outcome: 'completed', item: 'A', agentId: 'a1', body: 'A body' },
        { outcome: 'completed', item: 'B', agentId: 'a2', body: 'B body' },
        { outcome: 'aborted', item: 'C', state: 'not_started', body: 'C never started' },
      ]),
    );
    expect(rows.map((r) => r.id)).toEqual(['a1', 'a2', 'C']);
    expect(rows.map((r) => r.agentId)).toEqual(['a1', 'a2', undefined]);
    expect(rows[2]?.phase).toBe('cancelled');
    expect(rows[2]?.activity).toBe('C never started');
    expect(rows[2]?.detail).toBe('C never started');
  });

  it('carries the full saved result as row detail for members that have no agent id', () => {
    const restMember = member('task-1', '后台子任务', {
      phase: 'completed',
      text: 'first line\nsecond line\nthird line',
    });
    restMember.agentId = undefined;

    expect(rowsOf([restMember], null)[0]?.detail).toBe('first line\nsecond line\nthird line');
  });

  it('keeps the whole result body on result-only rows, not just its first line', () => {
    const rows = rowsOf(
      [],
      result([{ outcome: 'completed', item: 'A', body: 'headline\nrest of the body' }]),
    );
    expect(rows[0]?.activity).toBe('headline');
    expect(rows[0]?.detail).toBe('headline\nrest of the body');
  });

  it('does not duplicate a result row that a live member already covers', () => {
    const rows = rowsOf(
      [member('a1', '子任务 A', { phase: 'failed' })],
      result([{ outcome: 'aborted', item: 'A', agentId: 'a1', body: 'A body' }]),
    );
    expect(rows.map((r) => r.id)).toEqual(['a1']);
    expect(rows[0]?.phase).toBe('cancelled');
  });

  it('matches by item substring when agent ids disagree', () => {
    const rows = rowsOf(
      [member('a1', 'find unused exports in src', { phase: 'completed' })],
      result([{ outcome: 'aborted', item: 'unused exports', state: 'not_started', body: 'x' }]),
    );
    expect(rows.map((r) => r.id)).toEqual(['a1']);
  });
});

interface SwarmFixture {
  readonly resumed: number;
  readonly count: number;
}

const DESCRIPTION = 'Audit modules';
const agentOf = (number: number): string => `agent-${number}`;
const taskOf = (number: number): string => `src/module-${number}.ts`;

function inputOf({ resumed, count }: SwarmFixture): Record<string, unknown> {
  return {
    description: DESCRIPTION,
    subagent_type: 'explore',
    ...(resumed > 0 ? { resume_agent_ids: Object.fromEntries(Array.from({ length: resumed }, (_, i) => [agentOf(i + 1), `Continue part ${i + 1}`])) } : {}),
    ...(count > resumed ? { prompt_template: 'Audit {{item}}', items: Array.from({ length: count - resumed }, (_, i) => taskOf(resumed + i + 1)) } : {}),
  };
}

function live(number: number, phase: AppSubagentPhase, resumed = 0): SwarmMember {
  return { id: agentOf(number), agentId: agentOf(number), name: `${DESCRIPTION} #${number} (${number <= resumed ? 'resume' : 'explore'})`, phase, swarmIndex: number };
}

function refs(count: number) {
  return Array.from({ length: count }, (_, i) => ({ agent_id: agentOf(i + 1), role: 'member' as const, swarm_index: i + 1 }));
}

type Outcome = 'completed' | 'failed' | 'aborted';

function resultOf(fixture: SwarmFixture, outcomeOf: (number: number) => Outcome, options: { body?: string; notStartedFrom?: number } = {}): string {
  const rows = Array.from({ length: fixture.count }, (_, i) => {
    const number = i + 1;
    const outcome = outcomeOf(number);
    const unstarted = number >= (options.notStartedFrom ?? Infinity);
    const mode = number <= fixture.resumed ? ' mode="resume"' : ` item="${taskOf(number)}"`;
    const state = outcome === 'completed' ? '' : ` state="${unstarted ? 'not_started' : 'started'}"`;
    return `<subagent${unstarted ? '' : ` agent_id="${agentOf(number)}"`}${mode}${state} outcome="${outcome}">${options.body ?? 'done'}</subagent>`;
  });
  const summary = (['completed', 'failed', 'aborted'] as const)
    .map((outcome) => [outcome, Array.from({ length: fixture.count }, (_, i) => outcomeOf(i + 1)).filter((candidate) => candidate === outcome).length] as const)
    .filter(([, count]) => count > 0)
    .map(([outcome, count]) => `${outcome}: ${count}`)
    .join(', ');
  return ['<agent_swarm_result>', `<summary>${summary}</summary>`, ...rows, '</agent_swarm_result>'].join('\n');
}

function cutByOlderVersion(text: string): string {
  return [
    'Tool output exceeded 50000 characters; the full output was saved to a file.', 'tool_name: AgentSwarm', '', '[preview: chars [0, 4096)]', text.slice(0, 4096), '',
    `[elided: chars [4096, ${text.length - 1024})]`, '', `[preview: chars [${text.length - 1024}, ${text.length})]`, text.slice(-1024),
  ].join('\n');
}

function cardOf(fixture: SwarmFixture, input: Partial<Omit<SwarmCardInput, 'result'>> & { result?: string }) {
  const card: SwarmCardInput = { members: [], roster: swarmRosterOf(inputOf(fixture)), running: false, ...input, result: parseSwarmResult(input.result) };
  const rows = buildSwarmCardRows(card);
  const phases: Partial<Record<AppSubagentPhase, number>> = {};
  for (const row of rows) phases[row.phase] = (phases[row.phase] ?? 0) + 1;
  return { rows, phases, counts: swarmCardCounts(rows, card) };
}

describe('a swarm of 127 whose completion notices were lost', () => {
  const swarm = { resumed: 0, count: 127 };
  const lost = (from: number, to: number): SwarmMember[] =>
    Array.from({ length: 127 }, (_, i) => live(i + 1, i + 1 >= from && i + 1 <= to ? 'ended' : 'completed'));

  it('counts every member once the result lists them', () => {
    const { rows, phases, counts } = cardOf(swarm, { members: lost(1, 5), result: resultOf(swarm, () => 'completed') });
    expect(phases).toEqual({ completed: 127 });
    expect(counts).toMatchObject({ done: 127, total: 127 });
    expect(rows.map((row) => row.number)).toEqual(Array.from({ length: 127 }, (_, i) => i + 1));
  });

  it('counts every member from the summary when an older version cut the result', () => {
    const result = cutByOlderVersion(resultOf(swarm, () => 'completed', { body: 'Report. '.repeat(100) }));
    const { phases, counts } = cardOf(swarm, { members: lost(1, 5), result });
    expect(phases).toEqual({ completed: 127 });
    expect(counts).toMatchObject({ done: 127, total: 127 });
  });

  it('says which outcomes it cannot know when a cut result has several', () => {
    const outcome = (number: number): Outcome => (number === 3 ? 'failed' : number === 60 ? 'failed' : 'completed');
    const result = cutByOlderVersion(resultOf(swarm, outcome, { body: 'Report. '.repeat(100) }));
    const { rows, counts } = cardOf(swarm, { members: lost(1, 127).map((member, i) => (i < 40 ? live(i + 1, outcome(i + 1) as AppSubagentPhase) : member)), result });
    expect(rows).toHaveLength(127);
    expect(rows[2]?.phase).toBe('failed');
    expect(rows[59]?.phase).toBe('ended');
    expect(rows[126]?.phase).toBe('completed');
    expect(counts).toMatchObject({ done: 127, total: 127, failed: 2 });
  });

  it('rebuilds the whole list after a reload from the started members and the cut result', () => {
    const result = cutByOlderVersion(resultOf(swarm, () => 'completed', { body: 'Report. '.repeat(100) }));
    const { rows, phases } = cardOf(swarm, { result, call: { started: refs(127), latestTaskId: agentOf(127) } });
    expect(phases).toEqual({ completed: 127 });
    expect([rows[0]?.name, rows[63]?.name, rows[126]?.name]).toEqual([taskOf(1), taskOf(64), taskOf(127)]);
    expect(rows[63]?.agentId).toBe(agentOf(64));
  });
});

describe('members a swarm call resumes and starts', () => {
  it.each([
    { call: 'only resumed members', swarm: { resumed: 3, count: 3 } },
    { call: 'resumed and new members', swarm: { resumed: 4, count: 9 } },
    { call: 'only new members', swarm: { resumed: 0, count: 5 } },
  ])('counts $call before, while and after they run', ({ swarm }) => {
    const first = live(1, 'working', swarm.resumed);
    const running = cardOf(swarm, { members: [first], running: true, call: { started: refs(1), latestTaskId: agentOf(1) } });
    expect(running.counts).toMatchObject({ done: 0, total: swarm.count, running: 1, queued: swarm.count - 1 });
    expect(running.rows.map((row) => row.name)).toEqual(
      Array.from({ length: swarm.count }, (_, i) => live(i + 1, 'queued', swarm.resumed).name),
    );

    const finished = cardOf(swarm, { members: [first], result: resultOf(swarm, () => 'completed') });
    expect(finished.counts).toMatchObject({ done: swarm.count, total: swarm.count });
    expect(finished.rows.map((row) => [row.number, row.agentId, row.phase])).toEqual(
      Array.from({ length: swarm.count }, (_, i) => [i + 1, agentOf(i + 1), 'completed']),
    );
  });

  it('keeps members apart when a resumed one was started for the same item as a new one', () => {
    const roster = swarmRosterOf({ description: DESCRIPTION, resume_agent_ids: { 'agent-7': 'Continue' }, items: ['src/a.ts', 'src/b.ts'] });
    const result = parseSwarmResult([
      '<agent_swarm_result><summary>completed: 2, aborted: 1</summary>',
      '<subagent mode="resume" agent_id="agent-7" item="src/a.ts" outcome="completed">again</subagent>',
      '<subagent agent_id="agent-9" item="src/a.ts" outcome="completed">fresh</subagent>',
      '<subagent item="src/b.ts" state="not_started" outcome="aborted">stopped</subagent>',
      '</agent_swarm_result>',
    ]);
    const rows = buildSwarmCardRows({ members: [], result, roster, running: false });
    expect(rows.map((row) => [row.id, row.detail, row.phase])).toEqual([
      ['agent-7', 'again', 'completed'],
      ['agent-9', 'fresh', 'completed'],
      ['src/b.ts', 'stopped', 'cancelled'],
    ]);
  });

  it('gives every row its own id when a result repeats an agent', () => {
    const line = '<subagent agent_id="agent-1" outcome="completed">done</subagent>';
    const rows = rowsOf([], parseSwarmResult(`<agent_swarm_result><summary>completed: 2</summary>${line}${line}</agent_swarm_result>`));
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);
  });
});

describe('a swarm that did not finish normally', () => {
  const swarm = { resumed: 0, count: 8 };

  it('lists members that never started as cancelled when the user stops it', () => {
    const { rows, counts } = cardOf(swarm, {
      members: [live(1, 'completed'), live(2, 'working'), live(3, 'suspended')],
      result: resultOf(swarm, (number) => (number === 1 ? 'completed' : 'aborted'), { notStartedFrom: 4 }),
    });
    expect(rows.map((row) => row.phase)).toEqual(['completed', ...Array.from({ length: 7 }, () => 'cancelled')]);
    expect(counts).toMatchObject({ done: 8, total: 8, completed: 1, cancelled: 7 });
  });

  it('recognises a member that never started by a long item the server cut', () => {
    const items = ['short', ...['a', 'b'].map((end) => `${'long item '.repeat(30)}${end}`)];
    const rows = buildSwarmCardRows({
      members: [live(1, 'completed')],
      roster: swarmRosterOf({ description: DESCRIPTION, prompt_template: '{{item}}', items }),
      running: false,
      result: parseSwarmResult([
        '<agent_swarm_result><summary>completed: 1, aborted: 2</summary>',
        '<subagent agent_id="agent-1" item="short" outcome="completed">done</subagent>',
        ...items.slice(1).map((item) => `<subagent item="${item.slice(0, 200)}…" state="not_started" outcome="aborted">stopped</subagent>`),
        '</agent_swarm_result>',
      ]),
    });
    expect(rows.map((row) => [row.number, row.name, row.phase, row.detail])).toEqual([
      [1, `${DESCRIPTION} #1 (explore)`, 'completed', 'done'],
      [2, `${DESCRIPTION} #2 (coder)`, 'cancelled', 'stopped'],
      [3, `${DESCRIPTION} #3 (coder)`, 'cancelled', 'stopped'],
    ]);
  });

  it('does not call members running or finished when the server died before a result', () => {
    const { rows } = cardOf(swarm, { members: [live(1, 'completed'), live(2, 'working')], call: { started: refs(5), latestTaskId: agentOf(5) } });
    expect(rows.map((row) => row.phase)).toEqual(['completed', 'ended', 'ended', 'ended', 'ended', 'cancelled', 'cancelled', 'cancelled']);
  });

  it('shows the error of a member whose failure notice was lost', () => {
    const { rows } = cardOf({ resumed: 0, count: 2 }, { members: [live(1, 'ended'), live(2, 'completed')], result: resultOf({ resumed: 0, count: 2 }, (n) => (n === 1 ? 'failed' : 'completed'), { body: 'Provider error\nat step 3' }) });
    expect(rows[0]).toMatchObject({ phase: 'failed', activity: 'Provider error', detail: 'Provider error\nat step 3' });
  });
});

describe('a swarm that is still running after a reconnect', () => {
  const swarm = { resumed: 0, count: 127 };
  const listed = [...Array.from({ length: 20 }, (_, i) => live(i + 1, 'completed')), ...Array.from({ length: 30 }, (_, i) => live(i + 31, 'working'))];

  it('tells members that ended meanwhile from members that never started', () => {
    const { phases, counts } = cardOf(swarm, { members: listed, running: true, call: { started: refs(60), latestTaskId: agentOf(60) } });
    expect(phases).toEqual({ completed: 20, ended: 10, working: 30, queued: 67 });
    expect(counts).toMatchObject({ done: 30, total: 127, running: 30, queued: 67 });
  });

  it('shows a member as running from the moment it starts', () => {
    const { rows } = cardOf(swarm, { members: listed, running: true, call: { started: refs(61), latestTaskId: agentOf(60) } });
    expect(rows[60]?.phase).toBe('working');
  });

  it('takes the counts from the progress the server reports', () => {
    const progress = { total: 127, queued: 60, running: 25, suspended: 7, completed: 33, failed: 1, aborted: 1 };
    const { rows, counts } = cardOf(swarm, { members: listed, running: true, call: { started: refs(67), latestTaskId: agentOf(66), progress } });
    expect(counts).toEqual({ total: 127, done: 35, queued: 60, running: 25, suspended: 7, completed: 33, failed: 1, cancelled: 1 });
    expect(rows).toHaveLength(127);
  });

  it('never counts back when a member ends before the next progress report', () => {
    const progress = { total: 127, queued: 77, running: 40, suspended: 0, completed: 10, failed: 0, aborted: 0 };
    const { counts } = cardOf(swarm, { members: listed, running: true, call: { started: refs(50), progress } });
    expect(counts).toMatchObject({ total: 127, done: 20, queued: 77, running: 30, suspended: 0 });
  });
});

describe('createSwarmCardRows', () => {
  it('replaces only the rows of members that changed', () => {
    const swarm = { resumed: 0, count: 1_000 };
    const roster = swarmRosterOf(inputOf(swarm));
    const members = Array.from({ length: 1_000 }, (_, i) => live(i + 1, 'working'));
    const next = createSwarmCardRows();
    const before = next({ members, result: null, roster, running: true });
    const after = next({ members: members.map((member, i) => (i === 41 ? live(42, 'completed') : member)), result: null, roster, running: true });
    expect(after.filter((row, i) => row !== before[i]).map((row) => row.number)).toEqual([42]);
    expect(next({ members: [...members.slice(0, 41), live(42, 'completed'), ...members.slice(42)], result: null, roster, running: true })).toBe(after);
  });
});
