import { existsSync, readFileSync } from 'node:fs';

import type { LoadModelMember } from '#/load/model';
import type { SwarmCall, TaskFrame } from '#/load/swarm-client';
import { memberItem, reportOf, type SwarmPlan } from '#/load/swarm-script';

export interface SwarmResultRow {
  readonly item?: string;
  readonly agentId?: string;
  readonly outcome?: string;
  readonly truncated: boolean;
  readonly body: string;
}

export interface RowAccount {
  readonly chars: number;
  readonly summary: string;
  readonly rows: number;
  readonly missing: number;
  readonly duplicates: number;
  readonly outcomes: Readonly<Record<string, number>>;
  readonly truncatedRows: number;
  readonly wholeReports: number;
}

export interface SwarmAccount {
  readonly members: number;
  readonly model: { readonly seen: number; readonly reported: number; readonly reportedTwice: number; readonly repeatedSteps: number; readonly sentAgain: number; readonly aborted: number; readonly rateLimited: number };
  readonly result?: RowAccount;
  readonly savedResult?: RowAccount;
  readonly frames: {
    readonly started: number;
    readonly ended: number;
    readonly endedTwice: number;
    readonly neverEnded: number;
    readonly neverStarted: number;
    readonly outcomes: Readonly<Record<string, number>>;
    readonly suspensions: number;
    readonly retries: number;
    readonly lowestIndex?: number;
    readonly highestIndex?: number;
  };
  readonly page: { readonly rows: number; readonly running: number; readonly outcomes: Readonly<Record<string, number>>; readonly callOutcome?: string; readonly resultRows?: number; readonly sameResult?: boolean };
  readonly progress: { readonly updates: number; readonly busiestSecond: number; readonly inconsistent: number; readonly last?: Readonly<Record<string, unknown>> };
}

export interface SwarmEvidence {
  readonly plan: SwarmPlan;
  readonly reportChars: number;
  readonly members: readonly LoadModelMember[];
  readonly result?: string;
  readonly call?: SwarmCall;
  readonly tasks: readonly TaskFrame[];
  readonly rows: readonly TaskFrame[];
}

const ROW = /<subagent((?:\s+[a-z_]+="[^"]*")*)\s*>/g;
const ROW_END = '</subagent>';
const SAVED_PATH = /^output_path: (.+?)\]?$/m;

export function swarmRows(text: string): readonly SwarmResultRow[] {
  return [...text.matchAll(ROW)].map((match) => {
    const attributes = new Map([...match[1]!.matchAll(/([a-z_]+)="([^"]*)"/g)].map(([, name, value]) => [name!, value!]));
    const start = match.index + match[0].length;
    const end = text.indexOf(ROW_END, start);
    return {
      item: attributes.get('item'),
      agentId: attributes.get('agent_id'),
      outcome: attributes.get('outcome'),
      truncated: attributes.get('truncated') === 'true',
      body: text.slice(start, end < 0 ? undefined : end),
    };
  });
}

export function swarmAccount({ plan, reportChars, members, result, call, tasks, rows }: SwarmEvidence): SwarmAccount {
  const items = Array.from({ length: plan.members }, (_, index) => memberItem(plan.round, index + 1));
  const ran = members.filter((member) => member.pass === plan.pass && items.includes(member.item));
  const started = new Map<string, TaskFrame>();
  const ends = new Map<string, number>();
  let suspensions = 0;
  let retries = 0;
  for (const task of tasks) {
    if (task.status === 'ended') {
      ends.set(task.task_id, (ends.get(task.task_id) ?? 0) + 1);
      continue;
    }
    if (task.phase === 'suspended') suspensions += 1;
    else if (started.has(task.task_id)) retries += 1;
    if (!started.has(task.task_id)) started.set(task.task_id, task);
  }
  const indexes = tasks.flatMap((task) => (task.swarm_index === undefined ? [] : [task.swarm_index]));
  const saved = result === undefined ? undefined : SAVED_PATH.exec(result)?.[1];
  return {
    members: plan.members,
    model: {
      seen: ran.length,
      reported: ran.filter((member) => member.reports > 0).length,
      reportedTwice: ran.filter((member) => member.reports > 1).length,
      repeatedSteps: sum(ran, (member) => member.repeated),
      sentAgain: sum(ran, (member) => member.sentAgain),
      aborted: sum(ran, (member) => member.aborted),
      rateLimited: sum(ran, (member) => member.rateLimited),
    },
    result: result === undefined ? undefined : rowAccount(result, plan, items, reportChars),
    savedResult: saved !== undefined && existsSync(saved) ? rowAccount(readFileSync(saved, 'utf8'), plan, items, reportChars) : undefined,
    frames: {
      started: started.size,
      ended: ends.size,
      endedTwice: [...ends.values()].filter((count) => count > 1).length,
      neverEnded: [...started.keys()].filter((id) => !ends.has(id)).length,
      neverStarted: Math.max(0, plan.members - started.size),
      outcomes: countBy(tasks.filter((task) => task.status === 'ended'), (task) => task.outcome ?? 'none'),
      suspensions,
      retries,
      lowestIndex: indexes.length === 0 ? undefined : Math.min(...indexes),
      highestIndex: indexes.length === 0 ? undefined : Math.max(...indexes),
    },
    page: {
      rows: rows.length,
      running: rows.filter((row) => row.status === 'running').length,
      outcomes: countBy(rows.filter((row) => row.status === 'ended'), (row) => row.outcome ?? 'none'),
      callOutcome: call?.outcome,
      resultRows: call?.output === undefined ? undefined : swarmRows(call.output).length,
      sameResult: call?.output === undefined || result === undefined ? undefined : result.endsWith(call.output),
    },
    progress: progressAccount(call),
  };
}

const PROGRESS_COUNTS = ['queued', 'running', 'suspended', 'completed', 'failed', 'aborted'] as const;

function progressAccount(call: SwarmCall | undefined): SwarmAccount['progress'] {
  const updates = call?.progress ?? [];
  return {
    updates: updates.length,
    busiestSecond: Math.max(0, ...Object.values(countBy(updates, ({ at }) => String(Math.floor(at / 1_000))))),
    inconsistent: updates.filter(({ value }) => value['total'] !== PROGRESS_COUNTS.reduce((total, name) => total + Number(value[name]), 0)).length,
    last: updates.at(-1)?.value,
  };
}

function rowAccount(text: string, plan: SwarmPlan, items: readonly string[], reportChars: number): RowAccount {
  const rows = swarmRows(text);
  const seen = countBy(rows, (row) => row.item ?? '');
  const reports = new Map(items.map((item, index) => [item, reportOf({ round: plan.round, index: index + 1, pass: plan.pass }, reportChars)]));
  return {
    chars: text.length,
    summary: /<summary>(.*?)<\/summary>/s.exec(text)?.[1] ?? '',
    rows: rows.length,
    missing: items.filter((item) => seen[item] === undefined).length,
    duplicates: Object.values(seen).filter((count) => count > 1).length,
    outcomes: countBy(rows, (row) => row.outcome ?? 'none'),
    truncatedRows: rows.filter((row) => row.truncated).length,
    wholeReports: rows.filter((row) => row.item !== undefined && row.body.trim() === reports.get(row.item)).length,
  };
}

function countBy<Value>(values: readonly Value[], key: (value: Value) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[key(value)] = (counts[key(value)] ?? 0) + 1;
  return counts;
}

function sum<Value>(values: readonly Value[], of: (value: Value) => number): number {
  return values.reduce((total, value) => total + of(value), 0);
}
