
import type { AppSubagentPhase } from '../api/types';
import type { SwarmResult, SwarmResultSubagent } from '../lib/parseSwarmResult';
import { createRowMemo } from './rowMemo';
import type { SwarmMember } from './swarmGroups';
import { swarmMemberName, type SwarmRoster, type SwarmSlot } from './swarmRoster';
import type { SwarmCallState } from './types';

export interface SwarmCardRow {
  id: string;
  number: number;
  agentId?: string;
  taskId?: string;
  name: string;
  activity: string;
  detail: string;
  phase: AppSubagentPhase;
  suspendedReason?: string;
  attempt?: number;
  retryAt?: string;
}

export interface SwarmCardInput {
  readonly members: readonly SwarmMember[];
  readonly result: SwarmResult | null;
  readonly roster: SwarmRoster;
  readonly running: boolean;
  readonly call?: SwarmCallState;
}

export interface SwarmCardCounts {
  readonly total: number;
  readonly done: number;
  readonly queued: number;
  readonly running: number;
  readonly suspended: number;
  readonly completed: number;
  readonly failed: number;
  readonly cancelled: number;
}

interface Entry {
  readonly index: number;
  agentId?: string;
  member?: SwarmMember;
  slot?: SwarmSlot;
  result?: SwarmResultSubagent;
  readonly started: boolean;
}

const UNNUMBERED = Number.MAX_SAFE_INTEGER;
const CUT_MARK = '…';

function lastNonEmptyLine(text: string | undefined): string {
  if (!text) return '';
  return text.split('\n').map((l) => l.trimEnd()).filter(Boolean).at(-1) ?? '';
}

export function swarmMemberActivity(member: SwarmMember): string {
  return (
    member.suspendedReason ||
    lastNonEmptyLine(member.text) ||
    lastNonEmptyLine(member.outputLines?.join('\n')) ||
    ''
  );
}

export function swarmMemberDetail(member: SwarmMember): string {
  return (member.text || member.outputLines?.join('\n') || '').trim();
}

const memberTexts = new WeakMap<SwarmMember, Pick<SwarmCardRow, 'activity' | 'detail'>>();

function memberText(member: SwarmMember): Pick<SwarmCardRow, 'activity' | 'detail'> {
  let text = memberTexts.get(member);
  if (text === undefined) memberTexts.set(member, (text = { activity: swarmMemberActivity(member), detail: swarmMemberDetail(member) }));
  return text;
}

function stripAgentType(name: string, subagentType: string | undefined): string {
  if (subagentType === undefined) return name;
  const suffix = ` (${subagentType})`;
  return name.endsWith(suffix) ? name.slice(0, name.length - suffix.length) : name;
}

function outcomeToPhase(outcome: string): AppSubagentPhase {
  if (outcome === 'completed') return 'completed';
  if (outcome === 'failed') return 'failed';
  if (outcome === 'aborted') return 'cancelled';
  return 'working';
}

class SwarmEntries {
  readonly all: Entry[] = [];
  private readonly byIndex = new Map<number, Entry>();
  private readonly byAgent = new Map<string, Entry[]>();

  add(entry: Entry): Entry {
    this.all.push(entry);
    if (!this.byIndex.has(entry.index)) this.byIndex.set(entry.index, entry);
    this.setAgent(entry, entry.agentId);
    return entry;
  }

  at(index: number | undefined): Entry | undefined {
    return index === undefined ? undefined : this.byIndex.get(index);
  }

  ofAgent(agentId: string | undefined): readonly Entry[] {
    return agentId === undefined ? [] : this.byAgent.get(agentId) ?? [];
  }

  setAgent(entry: Entry, agentId: string | undefined): void {
    if (agentId === undefined) return;
    entry.agentId = agentId;
    const known = this.byAgent.get(agentId);
    if (known === undefined) this.byAgent.set(agentId, [entry]);
    else if (!known.includes(entry)) known.push(entry);
  }
}

function startedMembers({ members, call }: SwarmCardInput): SwarmEntries {
  const entries = new SwarmEntries();
  for (const member of members) entries.add({ index: member.swarmIndex, agentId: member.agentId, member, started: true });
  for (const { agent_id: agentId, swarm_index: index } of call?.started ?? []) {
    if (entries.ofAgent(agentId).length === 0) entries.add({ index: index ?? UNNUMBERED, agentId, started: true });
  }
  return entries;
}

function addRequestedMembers(entries: SwarmEntries, { roster, result, call }: SwarmCardInput): void {
  const listsAll = call?.progress !== undefined || (call?.started.length ?? 0) > 0;
  const limit = result?.total ?? (listsAll ? roster.slots.length : 0);
  for (const slot of roster.slots) {
    const entry = entries.at(slot.index) ?? entries.ofAgent(slot.agentId).find((candidate) => candidate.slot === undefined);
    if (entry !== undefined) entry.slot = slot;
    else if (entries.all.length < limit) entries.add({ index: slot.index, agentId: slot.agentId, slot, started: false });
  }
}

function numberInResult(result: SwarmResult, row: number): number | undefined {
  const listed = result.subagents.length;
  if (result.rowsAfterGap === undefined) return listed === result.total ? row + 1 : undefined;
  return row < listed - result.rowsAfterGap ? row + 1 : result.total - (listed - 1 - row);
}

function namesItem(label: string, item: string): boolean {
  return label === item || (label.endsWith(CUT_MARK) && item.startsWith(label.slice(0, -CUT_MARK.length)));
}

function describesEntry(sub: SwarmResultSubagent, entry: Entry): boolean {
  if (sub.agentId !== undefined && entry.agentId !== undefined && sub.agentId !== entry.agentId) return false;
  const item = entry.slot?.agentId === undefined ? entry.slot?.task : undefined;
  return sub.item === undefined || item === undefined || namesItem(sub.item, item);
}

function assignResults(entries: SwarmEntries, result: SwarmResult): void {
  const isFree = (entry: Entry): boolean => entry.result === undefined;
  result.subagents.forEach((sub, row) => {
    const index = numberInResult(result, row);
    const numbered = entries.at(index);
    const entry =
      entries.ofAgent(sub.agentId).find(isFree) ??
      (numbered !== undefined && isFree(numbered) && describesEntry(sub, numbered) ? numbered : undefined) ??
      entries.all.find((candidate) => isFree(candidate) && sub.item !== undefined && candidate.member?.name.includes(sub.item) === true && describesEntry(sub, candidate)) ??
      entries.add({ index: index ?? UNNUMBERED, agentId: sub.agentId, started: sub.state !== 'not_started' });
    entries.setAgent(entry, sub.agentId);
    entry.result = sub;
  });
}

function reportedPhase({ result, member }: Entry): AppSubagentPhase | undefined {
  if (result !== undefined) return outcomeToPhase(result.outcome);
  return member?.phase === 'completed' || member?.phase === 'failed' || member?.phase === 'cancelled' ? member.phase : undefined;
}

function unreportedOutcomes(entries: readonly Entry[], result: SwarmResult): AppSubagentPhase[] {
  const left = new Map<AppSubagentPhase, number>([['completed', result.completed], ['failed', result.failed], ['cancelled', result.aborted]]);
  for (const entry of entries) {
    const phase = reportedPhase(entry);
    if (phase !== undefined) left.set(phase, (left.get(phase) ?? 0) - 1);
  }
  return [...left].filter(([, count]) => count > 0).map(([phase]) => phase);
}

function createPhaseOf({ call, running, result }: SwarmCardInput, entries: readonly Entry[]): (entry: Entry) => AppSubagentPhase {
  const unreported = result === null ? [] : unreportedOutcomes(entries, result);
  const newest = call?.started.at(-1)?.agent_id;
  const starting = newest === call?.latestTaskId ? undefined : newest;
  return (entry) => {
    const reported = reportedPhase(entry);
    if (reported !== undefined) return reported;
    if (running) {
      if (entry.member !== undefined) return entry.member.phase;
      if (!entry.started) return 'queued';
      return call?.progress !== undefined || entry.agentId === starting ? 'working' : 'ended';
    }
    if (unreported.length === 1) return unreported[0]!;
    return entry.started || (unreported.length > 0 && !unreported.includes('cancelled')) ? 'ended' : 'cancelled';
  };
}

function sharedAgentType(members: readonly SwarmMember[]): string | undefined {
  const type = members[0]?.subagentType;
  return type !== undefined && members.every((member) => member.subagentType === type) ? type : undefined;
}

function createNameOf({ members, roster }: SwarmCardInput): (entry: Entry, number: number) => string {
  const type = sharedAgentType(members);
  return ({ member, result, slot }, number) => {
    if (member !== undefined) return stripAgentType(member.name, type);
    const task = (slot?.agentId === undefined ? slot?.task : undefined) ?? result?.item;
    const name = roster.description === undefined ? undefined : swarmMemberName(roster, { index: number, agentId: slot?.agentId });
    return (members.length === 0 ? task ?? name : name ?? task) ?? `subagent ${number}`;
  };
}

function toRow(entry: Entry, number: number, name: string, phase: AppSubagentPhase): SwarmCardRow {
  const { member, result } = entry;
  const text = member === undefined ? undefined : memberText(member);
  const waiting = phase === 'suspended' ? member : undefined;
  return {
    id: member?.id ?? entry.agentId ?? result?.item ?? `member-${number}`,
    number,
    agentId: entry.agentId,
    taskId: member?.id,
    name,
    activity: result !== undefined && member?.phase !== phase ? result.body.split('\n')[0] ?? '' : text?.activity ?? '',
    detail: text?.detail || (result?.body ?? ''),
    phase,
    suspendedReason: waiting?.suspendedReason,
    attempt: waiting?.attempt,
    retryAt: waiting?.retryAt,
  };
}

function withUniqueIds(rows: SwarmCardRow[]): SwarmCardRow[] {
  const seen = new Set<string>();
  return rows.map((row) => {
    const id = seen.has(row.id) ? `${row.id}#${row.number}` : row.id;
    seen.add(id);
    return id === row.id ? row : { ...row, id };
  });
}

export function buildSwarmCardRows(input: SwarmCardInput): SwarmCardRow[] {
  const { result } = input;
  const entries = startedMembers(input);
  addRequestedMembers(entries, input);
  if (result !== null) assignResults(entries, result);
  const surplus = result === null ? 0 : Math.max(0, entries.all.length - result.total);
  const unplaced = new Set(surplus === 0 ? [] : entries.all.filter((entry) => !entry.started && entry.result === undefined).slice(-surplus));
  const listed = entries.all.filter((entry) => !unplaced.has(entry)).toSorted((a, b) => a.index - b.index);
  const phaseOf = createPhaseOf(input, listed);
  const nameOf = createNameOf(input);
  return withUniqueIds(listed.map((entry, position) => {
    const number = entry.index >= 1 && entry.index < UNNUMBERED ? entry.index : position + 1;
    return toRow(entry, number, nameOf(entry, number), phaseOf(entry));
  }));
}

export function createSwarmCardRows(): (input: SwarmCardInput) => SwarmCardRow[] {
  const memo = createRowMemo<SwarmCardRow>((row) => row.id);
  return (input) => memo(buildSwarmCardRows(input));
}

export function swarmCardCounts(rows: readonly SwarmCardRow[], { result, roster, running, call }: SwarmCardInput): SwarmCardCounts {
  const phases: Record<AppSubagentPhase, number> = { queued: 0, working: 0, suspended: 0, completed: 0, failed: 0, cancelled: 0, ended: 0 };
  for (const row of rows) phases[row.phase] += 1;
  const done = phases.completed + phases.failed + phases.cancelled + phases.ended;
  if (!running && result !== null && result.completed + result.failed + result.aborted > 0) {
    const { total, completed, failed, aborted: cancelled } = result;
    return { total, done: total, queued: 0, running: 0, suspended: 0, completed, failed, cancelled };
  }
  const progress = running ? call?.progress : undefined;
  if (progress !== undefined) {
    const { total, queued, suspended, completed, failed, aborted: cancelled } = progress;
    return { total, done: Math.max(completed + failed + cancelled, done), queued, running: progress.running, suspended, completed, failed, cancelled };
  }
  const total = Math.max(rows.length, roster.slots.length);
  return {
    total,
    done,
    queued: running ? total - done - phases.working - phases.suspended : 0,
    running: phases.working,
    suspended: phases.suspended,
    completed: phases.completed,
    failed: phases.failed,
    cancelled: phases.cancelled,
  };
}
