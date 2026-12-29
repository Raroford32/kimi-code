export interface SwarmSlot {
  readonly index: number;
  readonly agentId?: string;
  readonly task?: string;
}

export interface SwarmRoster {
  readonly description?: string;
  readonly agentType?: string;
  readonly slots: readonly SwarmSlot[];
  readonly resumed: ReadonlyMap<string, SwarmSlot>;
}

const DEFAULT_AGENT_TYPE = 'coder';
const NO_ROSTER: SwarmRoster = { slots: [], resumed: new Map() };

const rosters = new WeakMap<object, SwarmRoster>();

function text(value: unknown): string | undefined {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed.length > 0 ? trimmed : undefined;
}

export function swarmRosterOf(input: unknown): SwarmRoster {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return NO_ROSTER;
  let roster = rosters.get(input);
  if (roster === undefined) rosters.set(input, (roster = readRoster(input as Record<string, unknown>)));
  return roster;
}

function readRoster(args: Record<string, unknown>): SwarmRoster {
  const resumeAgents = args['resume_agent_ids'];
  const items = args['items'];
  const slots: SwarmSlot[] = [];
  const resumed = new Map<string, SwarmSlot>();
  if (typeof resumeAgents === 'object' && resumeAgents !== null && !Array.isArray(resumeAgents)) {
    for (const [agentId, prompt] of Object.entries(resumeAgents)) {
      const slot: SwarmSlot = { index: slots.length + 1, agentId: agentId.trim(), task: text(prompt) };
      slots.push(slot);
      if (!resumed.has(agentId.trim())) resumed.set(agentId.trim(), slot);
    }
  }
  if (Array.isArray(items)) {
    for (const item of items) slots.push({ index: slots.length + 1, task: text(item) });
  }
  return { description: text(args['description']), agentType: text(args['subagent_type']), slots, resumed };
}

export function swarmMemberTask(
  roster: SwarmRoster,
  member: { readonly agentId?: string; readonly swarmIndex?: number },
): string | undefined {
  const resumed = member.agentId === undefined ? undefined : roster.resumed.get(member.agentId);
  if (resumed !== undefined) return resumed.task;
  const slot = member.swarmIndex === undefined ? undefined : roster.slots[member.swarmIndex - 1];
  return slot?.agentId === undefined ? slot?.task : undefined;
}

export function swarmMemberName(roster: SwarmRoster, slot: Pick<SwarmSlot, 'index' | 'agentId'>): string {
  const type = slot.agentId === undefined ? roster.agentType ?? DEFAULT_AGENT_TYPE : 'resume';
  return [roster.description, `#${slot.index}`, `(${type})`].filter(Boolean).join(' ');
}
