import { Disposable, toDisposable } from '#/_base/di/lifecycle';
import { ILogService } from '#/_base/log/log';
import { readMemory, readOutOfMemoryKills, type MemoryRoom } from '#/_base/utils/processMemory';
import { IBashParserService } from '#/app/bashParser/bashParser';
import { IConfigService } from '#/app/config/config';
import { resolveAgentTaskConfig } from '#/features/task/agent/configSection';

import { commandKinds } from './commandKinds';
import type { AdmittedCommand, CommandRequest, ICommandMemoryService, OutOfMemoryKill } from './commandMemory';
import { CommandUses } from './commandUses';
import { measureSessions, type SessionUse } from './sessionUse';

const MB = 1024 ** 2;

const WATCH_INTERVAL_MS = 250;
const LONGEST_LOOK_INTERVAL_MS = 10_000;
const LOOK_TIME_SHARE = 0.02;
const READING_VALID_MS = 50;

// New subagents of a swarm wait below 10%. Commands stop earlier, so that they do not hold back the swarm.
const RESERVE_SHARE = 0.15;
const LARGEST_RESERVE = 6144 * MB;

// A command of a new kind is taken to need as much as a large build, but at most a quarter of what commands can use.
const NEW_KIND_SHARE = 0.25;
const NEW_KIND_LEAST = 256 * MB;
const NEW_KIND_MOST = 2048 * MB;

const SMALLEST_NEED = 16 * MB;
const SMALL_NEED_MARGIN = 8;
const OUTGROWN = 1.25;
const KILLED_NEEDED_MORE = 1.5;
const GROWN = 1.1;
const SETTLED_AFTER_MS = 30_000;
const BUSY_CORES = 0.5;

// A foreground command moves to the background after 5 minutes at the latest, and no command waits longer than that for its turn.
const LONGEST_WAIT_MS = 5 * 60_000;

const KILLED = new Set([137, -1]);

export const RECOVERY = { of: (limit: number): number => 1 / limit };

const LANES = ['light', 'foreground', 'background'] as const;
type Lane = (typeof LANES)[number];

export interface CommandHost {
  /** Empty where the memory of running commands cannot be measured. */
  readMemory(): readonly MemoryRoom[];
  readOutOfMemoryKills(): number;
  measureSessions(leaders: ReadonlySet<number>): ReadonlyMap<number, SessionUse>;
}

interface Command {
  readonly kinds: readonly string[];
  readonly lane: Lane;
}

interface WaitingCommand extends Command {
  readonly start: () => void;
  firstSince: number | undefined;
}

interface RunningCommand extends Command {
  readonly startedAt: number;
  readonly expectedBytes: number;
  readonly killsBefore: number;
  background: boolean;
  pid: number | undefined;
  usedBytes: number;
  peakBytes: number;
  learnedBytes: number;
  grownTo: number;
  grownAt: number;
  cpuMs: number;
}

const thisMachine: CommandHost = {
  readMemory: () => (process.platform === 'linux' ? readMemory() : []),
  readOutOfMemoryKills,
  measureSessions,
};

export class CommandMemoryService extends Disposable implements ICommandMemoryService {
  declare readonly _serviceBrand: undefined;

  private readonly uses = new CommandUses();
  private readonly running = new Set<RunningCommand>();
  private readonly waiting: Readonly<Record<Lane, Set<WaitingCommand>>> = { light: new Set(), foreground: new Set(), background: new Set() };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private mostAtOnce = Number.POSITIVE_INFINITY;
  private rooms: readonly MemoryRoom[] = [];
  private roomsReadAt = Number.NEGATIVE_INFINITY;
  private lookedAt = Number.NEGATIVE_INFINITY;
  private lookMs = 0;
  private busy = true;

  constructor(
    @IConfigService private readonly config: IConfigService,
    @IBashParserService private readonly bashParser: IBashParserService,
    @ILogService private readonly log: ILogService,
    private readonly host: CommandHost = thisMachine,
  ) {
    super();
    this._register(toDisposable(() => clearTimeout(this.timer)));
  }

  async admit(request: CommandRequest): Promise<AdmittedCommand> {
    request.signal.throwIfAborted();
    const command = this.describe(request);
    const inLine = LANES.slice(0, LANES.indexOf(command.lane) + 1).some((lane) => this.waiting[lane].size > 0);
    if (request.fromUser || (!inLine && this.canStart(command))) return this.start(command, request.background);
    return new Promise((resolve, reject) => {
      const lane = this.waiting[command.lane];
      const stop = (): void => {
        lane.delete(waiting);
        reject(request.signal.reason as Error);
        this.startWaiting();
      };
      const waiting: WaitingCommand = {
        ...command,
        firstSince: undefined,
        start: () => {
          request.signal.removeEventListener('abort', stop);
          lane.delete(waiting);
          resolve(this.start(command, request.background));
        },
      };
      request.signal.addEventListener('abort', stop, { once: true });
      if (!this.someoneWaits) this.log.info('commands wait for memory', { running: this.running.size, availableMb: this.readRooms().map(({ availableBytes }) => Math.round(availableBytes / MB)) });
      lane.add(waiting);
      request.onWait();
      this.startWaiting();
    });
  }

  private describe({ command, readOnly, background }: CommandRequest): Command {
    const kinds = readOnly ? [] : commandKinds(this.bashParser, command);
    return { kinds, lane: kinds.length === 0 ? 'light' : background ? 'background' : 'foreground' };
  }

  private start(command: Command, background: boolean): AdmittedCommand {
    const now = performance.now();
    if (this.running.size === 0) this.lookedAt = now;
    const running: RunningCommand = {
      ...command,
      startedAt: now,
      expectedBytes: this.expectedBytes(command.kinds),
      killsBefore: this.host.readOutOfMemoryKills(),
      background,
      pid: undefined,
      usedBytes: 0,
      peakBytes: 0,
      learnedBytes: 0,
      grownTo: 0,
      grownAt: now,
      cpuMs: 0,
    };
    this.running.add(running);
    this.busy = true;
    this.watch();
    return {
      started: (pid) => {
        running.pid = pid;
      },
      movedToBackground: () => {
        running.background = true;
        this.startWaiting();
      },
      ended: (exitCode) => this.ended(running, exitCode),
    };
  }

  private ended(command: RunningCommand, exitCode: number | null): OutOfMemoryKill | undefined {
    if (!this.running.delete(command)) return undefined;
    this.roomsReadAt = Number.NEGATIVE_INFINITY;
    const killed = exitCode !== null && KILLED.has(exitCode) && this.host.readOutOfMemoryKills() > command.killsBefore;
    if (killed) this.learnFromKill(command);
    else if (command.peakBytes > 0) this.learn(command);
    else if (exitCode === 0) this.uses.learn(command.kinds, 0);
    if (!killed && command.lane !== 'light') this.mostAtOnce += RECOVERY.of(this.mostAtOnce);
    this.startWaiting();
    return killed ? { usedBytes: command.usedBytes === 0 ? undefined : command.usedBytes, alone: this.running.size === 0 } : undefined;
  }

  private learnFromKill(command: RunningCommand): void {
    const others = this.runningHeavy;
    if (others > 0) this.mostAtOnce = Math.min(this.mostAtOnce, Math.ceil(others / 2));
    if (command.peakBytes > 0) this.uses.learn(command.kinds, command.peakBytes * KILLED_NEEDED_MORE);
    this.log.warn('the system killed a command for lack of memory', { usedMb: Math.round(command.usedBytes / MB), otherCommands: others, mostAtOnce: this.mostAtOnce });
  }

  private learn(command: RunningCommand): void {
    if (command.peakBytes <= command.learnedBytes) return;
    command.learnedBytes = command.peakBytes;
    this.uses.learn(command.kinds, command.peakBytes);
  }

  private startWaiting(): void {
    let earlierLaneWaits = false;
    for (const lane of LANES) {
      for (const first of this.waiting[lane]) {
        first.firstSince ??= performance.now();
        const waitedLongest = performance.now() - first.firstSince >= LONGEST_WAIT_MS;
        if (!waitedLongest && (earlierLaneWaits || !this.canStart(first))) break;
        first.start();
      }
      earlierLaneWaits ||= this.waiting[lane].size > 0;
    }
    this.watch();
  }

  private canStart({ kinds, lane }: Command): boolean {
    if (this.running.size === 0 || !this.limited) return true;
    const foregroundRuns = [...this.running].some(({ background }) => !background);
    if (!foregroundRuns && (lane !== 'background' || !this.busy)) return true;
    if (lane !== 'light' && this.runningHeavy >= Math.floor(this.mostAtOnce)) return false;
    this.look();
    const needBytes = Math.max(this.expectedBytes(kinds), SMALLEST_NEED);
    let growthBytes = 0;
    for (const running of this.running) growthBytes += this.growthOf(running);
    return this.readRooms().every((room) =>
      room.availableBytes - growthBytes - needBytes >= Math.min(this.reserveOf(room), needBytes * SMALL_NEED_MARGIN));
  }

  private get limited(): boolean {
    return resolveAgentTaskConfig(this.config)?.commandMinAvailableMemoryMb !== 0 && this.readRooms().length > 0;
  }

  private get someoneWaits(): boolean {
    return LANES.some((lane) => this.waiting[lane].size > 0);
  }

  private get runningHeavy(): number {
    return [...this.running].filter(({ lane }) => lane !== 'light').length;
  }

  private expectedBytes(kinds: readonly string[]): number {
    const known = this.uses.ofKinds(kinds);
    if (known !== undefined) return known;
    // Many subagents often start the same new command at once, before anybody knows what it takes. A single one is likely to be like others of its program.
    const newKinds = kinds.filter((kind) => this.uses.ofKinds([kind]) === undefined);
    const single = ![...this.running].some((running) => running.kinds.some((kind) => newKinds.includes(kind)));
    return (single ? this.uses.ofPrograms(kinds) : undefined) ?? this.newKindBytes();
  }

  private newKindBytes(): number {
    let usedBytes = 0;
    for (const running of this.running) usedBytes += running.usedBytes;
    const usableBytes = Math.min(...this.readRooms().map((room) => room.availableBytes + usedBytes - this.reserveOf(room)));
    return Math.min(Math.max(usableBytes * NEW_KIND_SHARE, NEW_KIND_LEAST), NEW_KIND_MOST);
  }

  /** What a running command is still likely to take on top of what it already has. */
  private growthOf({ kinds, usedBytes, expectedBytes }: RunningCommand): number {
    const expected = Math.max(this.uses.ofKinds(kinds) ?? expectedBytes, SMALLEST_NEED);
    return usedBytes > expected * OUTGROWN ? usedBytes : Math.max(0, expected - usedBytes);
  }

  private reserveOf({ totalBytes }: MemoryRoom): number {
    const configuredMb = resolveAgentTaskConfig(this.config)?.commandMinAvailableMemoryMb;
    return configuredMb === undefined ? Math.min(totalBytes * RESERVE_SHARE, LARGEST_RESERVE) : configuredMb * MB;
  }

  private readRooms(): readonly MemoryRoom[] {
    if (performance.now() - this.roomsReadAt >= READING_VALID_MS) {
      this.rooms = this.host.readMemory();
      this.roomsReadAt = performance.now();
    }
    return this.rooms;
  }

  private look(): void {
    const startedAt = performance.now();
    const elapsedMs = startedAt - this.lookedAt;
    const leaders = new Set([...this.running].flatMap(({ pid }) => pid ?? []));
    if (elapsedMs < this.shortestLookIntervalMs || leaders.size === 0) return;
    const uses = this.host.measureSessions(leaders);
    let cpuMs = 0;
    for (const running of this.running) {
      const use = running.pid === undefined ? undefined : uses.get(running.pid);
      if (use === undefined) continue;
      cpuMs += Math.max(0, use.cpuMs - running.cpuMs);
      running.cpuMs = use.cpuMs;
      running.usedBytes = use.bytes;
      running.peakBytes = Math.max(running.peakBytes, use.bytes);
      if (use.bytes > running.grownTo * GROWN) {
        running.grownTo = use.bytes;
        running.grownAt = startedAt;
      } else if (startedAt - running.grownAt >= Math.max(SETTLED_AFTER_MS, running.grownAt - running.startedAt)) {
        this.learn(running);
      }
    }
    this.busy = cpuMs > elapsedMs * BUSY_CORES;
    this.lookedAt = startedAt;
    this.lookMs = performance.now() - startedAt;
  }

  private get shortestLookIntervalMs(): number {
    return Math.max(WATCH_INTERVAL_MS, this.lookMs / LOOK_TIME_SHARE);
  }

  private watch(): void {
    clearTimeout(this.timer);
    const waits = this.someoneWaits;
    if (!waits && (this.running.size === 0 || !this.limited)) return;
    const youngestMs = performance.now() - Math.max(...[...this.running].map(({ startedAt }) => startedAt));
    const lookIntervalMs = Math.min(Math.max(youngestMs / 4, this.shortestLookIntervalMs), LONGEST_LOOK_INTERVAL_MS);
    this.timer = setTimeout(() => {
      this.look();
      this.startWaiting();
    }, waits ? WATCH_INTERVAL_MS : lookIntervalMs);
    if (!waits) this.timer.unref?.();
  }
}
