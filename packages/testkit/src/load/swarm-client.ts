import { WebSocket, type RawData } from 'ws';

import { WS_BEARER_PROTOCOL_PREFIX } from '#/kap/socket';
import type { KapFrame } from '#/kap/frames';

export interface SwarmClientOptions {
  readonly url: string;
  readonly token: string;
  readonly sessionId: string;
  readonly reconnectMs?: number;
}

export interface TaskFrame {
  readonly at: number;
  readonly task_id: string;
  readonly status: 'running' | 'ended';
  readonly outcome?: string;
  readonly phase?: string;
  readonly swarm_index?: number;
  readonly description?: string;
  readonly child_agent_id?: string;
  readonly parent_tool_call_id?: string;
  readonly started_at?: string;
  readonly state_reason?: string;
  readonly attempt?: number;
  readonly retry_at?: string;
}

export interface TaskList {
  readonly at: number;
  readonly tasks: readonly TaskFrame[];
  readonly ended_members?: readonly TaskFrame[];
}

export interface SwarmCall {
  readonly itemId: string;
  readonly progress: { readonly at: number; readonly value: Readonly<Record<string, unknown>> }[];
  status: string;
  outcome?: string;
  output?: string;
}

export interface Disconnection {
  readonly at: number;
  readonly code: number;
  readonly reason: string;
}

const MAIN = 'main';
const SWARM_TOOL = 'AgentSwarm';
const PROGRESS_FIELD = 'swarm.progress';

export class SwarmClient {
  readonly tasks: TaskFrame[] = [];
  readonly lists: TaskList[] = [];
  readonly calls = new Map<string, SwarmCall>();
  readonly rows = new Map<string, TaskFrame>();
  readonly disconnections: Disconnection[] = [];
  readonly lagMs: number[] = [];
  readonly frameCounts = new Map<string, number>();
  bytes = 0;
  largestFrame = 0;
  private readonly options: SwarmClientOptions;
  private readonly agents = new Set<string>([MAIN]);
  private readonly listeners = new Set<() => void>();
  private readonly turnEnds = new Map<string, string>();
  private socket: WebSocket | undefined;
  private closing = false;
  private requests = 0;

  constructor(options: SwarmClientOptions) {
    this.options = options;
  }

  get connected(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  get endedTurns(): number {
    return this.turnEnds.size;
  }

  get subscribed(): ReadonlySet<string> {
    return this.agents;
  }

  get swarmCalls(): readonly SwarmCall[] {
    return [...this.calls.values()];
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async connect(): Promise<void> {
    this.closing = false;
    const socket = new WebSocket(this.options.url, [`${WS_BEARER_PROTOCOL_PREFIX}${this.options.token}`], { perMessageDeflate: false });
    this.socket = socket;
    socket.on('message', (data: RawData) => this.receive(data));
    socket.on('error', () => undefined);
    socket.once('close', (code: number, reason: Buffer) => {
      this.disconnections.push({ at: Date.now(), code, reason: reason.toString('utf8') });
      if (this.closing || this.options.reconnectMs === undefined || this.socket !== socket) return;
      setTimeout(() => {
        if (!this.closing) void this.connect().catch(() => undefined);
      }, this.options.reconnectMs);
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('close', () => reject(new Error('The KAP WebSocket closed before it opened')));
    });
    this.subscribe([...this.agents]);
  }

  watch(agentIds: readonly string[]): void {
    for (const id of agentIds) this.agents.add(id);
    if (this.connected) this.subscribe([...this.agents]);
  }

  async disconnect(): Promise<void> {
    this.closing = true;
    const socket = this.socket;
    if (socket === undefined || socket.readyState === WebSocket.CLOSED) return;
    const closed = new Promise<void>((resolve) => {
      socket.once('close', () => resolve());
    });
    socket.close();
    const timer = setTimeout(() => socket.terminate(), 2_000);
    await closed;
    clearTimeout(timer);
  }

  private subscribe(agentIds: readonly string[]): void {
    this.requests += 1;
    this.socket?.send(JSON.stringify({ type: 'subscribe', request_id: `load-${this.requests}`, session_id: this.options.sessionId, agent_ids: agentIds }));
  }

  private receive(data: RawData): void {
    const text = (data as Buffer).toString('utf8');
    this.bytes += text.length;
    this.largestFrame = Math.max(this.largestFrame, text.length);
    const frame = JSON.parse(text) as KapFrame;
    this.frameCounts.set(frame.type, (this.frameCounts.get(frame.type) ?? 0) + 1);
    if (frame.type === 'ping') {
      this.socket?.send(JSON.stringify({ type: 'pong' }));
      return;
    }
    const now = Date.now();
    if (typeof frame['event_created_at'] === 'string') this.lagMs.push(now - Date.parse(frame['event_created_at']));
    if (this.apply(frame, now)) for (const listener of this.listeners) listener();
  }

  private apply(frame: KapFrame, at: number): boolean {
    if (frame['agent_id'] !== MAIN) return false;
    switch (frame.type) {
      case 'task':
        this.task({ ...(frame as unknown as TaskFrame), at });
        return true;
      case 'task.list':
        this.list({ at, tasks: (frame['tasks'] as readonly TaskFrame[]) ?? [], ended_members: frame['ended_members'] as readonly TaskFrame[] | undefined });
        return true;
      case 'turns':
        for (const turn of frame['turns'] as readonly { readonly turn_id: string; readonly status?: string; readonly outcome?: string; readonly items?: readonly Record<string, unknown>[] }[]) {
          for (const item of turn.items ?? []) this.item(item, at);
          if (turn.status === 'ended') this.turnEnds.set(turn.turn_id, turn.outcome ?? '');
        }
        return true;
      case 'turn.ended': {
        const turn = frame['turn'] as { readonly turn_id: string; readonly outcome?: string };
        this.turnEnds.set(turn.turn_id, turn.outcome ?? '');
        return true;
      }
      case 'item.started':
      case 'item.ended':
        this.item(frame['item'] as Record<string, unknown>, at);
        return true;
      case 'item.updated':
        this.update(String(frame['item_id']), frame['set'] as Record<string, unknown>, at);
        return true;
      default:
        return false;
    }
  }

  private task(frame: TaskFrame): void {
    this.tasks.push(frame);
    this.rows.set(frame.task_id, frame);
  }

  private list(list: TaskList): void {
    this.lists.push(list);
    const running = new Set(list.tasks.map((task) => task.task_id));
    for (const [id, row] of this.rows) if (row.status === 'running' && !running.has(id)) this.rows.delete(id);
    for (const task of [...list.tasks, ...(list.ended_members ?? [])]) this.rows.set(task.task_id, { ...task, at: list.at });
  }

  private item(item: Record<string, unknown>, at: number): void {
    if (item['type'] !== 'tool_call' || item['name'] !== SWARM_TOOL) return;
    const itemId = String(item['item_id']);
    const call = this.calls.get(itemId) ?? { itemId, progress: [], status: 'running' };
    this.calls.set(itemId, call);
    this.update(itemId, item, at);
  }

  private update(itemId: string, set: Record<string, unknown>, at: number): void {
    const call = this.calls.get(itemId);
    if (call === undefined) return;
    const progress = (set['fields'] as Record<string, unknown> | undefined)?.[PROGRESS_FIELD];
    if (progress !== undefined) call.progress.push({ at, value: progress as Readonly<Record<string, unknown>> });
    if (typeof set['status'] === 'string') call.status = set['status'];
    if (typeof set['outcome'] === 'string') call.outcome = set['outcome'];
    if (typeof set['output'] === 'string') call.output = set['output'];
  }
}
