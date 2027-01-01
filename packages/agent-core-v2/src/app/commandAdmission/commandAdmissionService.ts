import { availableParallelism } from 'node:os';

import { Disposable, toDisposable } from '#/_base/di/lifecycle';
import { ILogService } from '#/_base/log/log';
import { readIdleMs } from '#/_base/utils/cpuIdle';
import { cpuList } from '#/_base/utils/cpuLayout';
import { readCpuWaitMs } from '#/_base/utils/cpuWait';
import { readMemory, readOutOfMemoryKills, type MemoryRoom } from '#/_base/utils/processMemory';
import { IBashParserService } from '#/app/bashParser/bashParser';
import { IConfigService } from '#/app/config/config';
import { resolveAgentTaskConfig } from '#/features/task/agent/configSection';
import { IHostProcessService } from '#/os/interface/hostProcess';

import type { AdmittedCommand, CommandRequest, ICommandAdmissionService, OutOfMemoryKill } from './commandAdmission';
import { type CommandKinds, commandKinds } from './commandKinds';
import { CommandUses, scaledTo } from './commandUses';
import { addLoad, type CpuShare, type CpuUser, fairShare, loadOn, placeShare, SMALLEST_SHARE, wholeShare } from './cpuShares';
import { SessionMeter, type SessionUse, type SessionUses } from './sessionUse';

const MB = 1024 ** 2;

// New subagents of a swarm wait below 10%. Commands stop earlier, so that they do not hold back the swarm.
const RESERVE_SHARE = 0.15;
const LARGEST_RESERVE = 6144 * MB;
// Small commands do not queue behind a large one. Together, they may take this much of the reserve.
const SHARE_OF_RESERVE_FOR_SMALL = 0.25;
const SMALL = 32 * MB;
const NOTABLE = 64 * MB;

// Many subagents often start the same new command at once, before anybody knows what it takes. Then it is taken for a large build with a worker on each CPU of its share.
const FIRST_OF_NEW_KIND_PER_CPU = 32 * MB;
const MORE_OF_NEW_KIND_PER_CPU = 256 * MB;
const OUTGROWN = 1.25;
// More CPUs mean more workers. Together, these may take this much of the memory that is left, so that others can start too.
const LARGEST_PART_OF_MEMORY = 1 / 8;
const ROOMS_INTERVAL_MS = 10;

// The longer the running ones stay small, the less likely they are large builds. Otherwise a few long, idle commands would hold back all others.
// With less than 40 s, too many builds start while the first ones still download what they need, and the system kills some of them.
const CALM_HALF_LIFE_MS = 40_000;
const NOTABLE_GROWTH = 4 * MB;

// Commands are done sooner when a few of them share the CPUs than when all do, and with two threads for each CPU, none is idle while a thread waits for a disk.
const WANTED_FOR_EACH_CPU = 2;
const CPUS_OF_NEW_KIND = 2;
// The system shares the CPUs fairly, so short commands get done beside long ones, and need not wait for these to end.
const COUNTS_IN_FULL_MS = 20_000;
// What a command does shows only when it is looked at. So between two looks, however little the new ones seem to need, only some more start.
const LARGEST_GROWTH_BETWEEN_LOOKS = 0.25;
// Hundreds of commands that need little CPU time each can still keep this process waiting, because they wake up again and again.
const LARGEST_SHARE_OF_TIME_WAITING_FOR_CPU = 0.1;
const LEAST_CPUS_COUNTED = 0.5;
const CPU_WAIT_HALF_LIFE_MS = 3_000;

// A command that uses this much of its CPUs could use more of them.
const COULD_USE_MORE_FROM = 0.5;
// Moving a command takes about a millisecond of CPU time for each of its processes.
const WORTH_MOVING = 1.5;
const STAYS_MS = 2_000;

// Commands that ended before anybody looked count as small. Next time, the same build can have something to do, so each start needs this many quick runs.
const QUICK_MS = 1_000;
const QUICK_RUNS_FOR_EACH = 3;

const RECOVERED_BY_EACH_END = 0.5;
const BUSY_CPUS = 0.5;
const LONGEST_WAIT_MS = 5 * 60_000;
const TELL_AFTER_MS = 200;
const LOG_INTERVAL_MS = 10_000;
const LOOK_INTERVAL_MS = 500;
const LONGEST_LOOK_INTERVAL_MS = 10_000;
const LARGEST_SHARE_OF_TIME_LOOKING = 0.05;

const KILLED_EXIT_CODES = new Set([137, -1]);

export interface CommandHost {
  /** Empty where the memory of running commands cannot be measured. */
  readMemory(): readonly MemoryRoom[];
  readOutOfMemoryKills(): number;
  measureSessions(leaders: ReadonlySet<number>): Promise<SessionUses>;
  readonly parallelism: number;
  /** For how long the main thread of this process was ready to run but had to wait for a CPU. */
  readCpuWaitMs(): number | undefined;
  /** For how long these CPUs had nothing to run, all together. */
  readIdleMs(cpus: readonly number[]): number | undefined;
}

function thisMachine(): CommandHost {
  const meter = new SessionMeter();
  return {
    readMemory: () => (process.platform === 'linux' ? readMemory() : []),
    readOutOfMemoryKills,
    measureSessions: (leaders) => meter.measure(leaders),
    parallelism: availableParallelism(),
    readCpuWaitMs,
    readIdleMs,
  };
}

interface Command extends CommandKinds {
  readonly readOnly: boolean;
  background: boolean;
}

interface WaitingCommand extends Command {
  /** Commands with the same one need the same. */
  readonly like: string;
  readonly start: (overtakes: boolean) => void;
  readonly telling: ReturnType<typeof setTimeout>;
  firstSince: number | undefined;
}

interface RunningCommand extends Command, CpuUser {
  readonly startedAt: number;
  readonly killsBefore: number;
  /** It is of a kind that ends soon. */
  readonly quick: boolean;
  readonly expectedAtStart: number;
  readonly wantedCpusAtStart: number;
  /** It started before a larger one that had waited for longer. */
  readonly overtook: boolean;
  /** How many CPUs its first tool sees. */
  readonly seenCpus: number;
  share: CpuShare | undefined;
  /** The CPUs that it had before, as the system lists them. */
  readonly formerCpus: Set<string>;
  readonly movedProcesses: Set<number>;
  movedAt: number;
  pid: number | undefined;
  usedBytes: number;
  peakBytes: number;
  cpuMs: number;
  wantedCpus: number | undefined;
  mostCpus: number;
  wantedCpuMs: number;
  seenMs: number;
  /** For how long it had the chance to take more memory and did not. */
  calmMs: number;
}

/** What the running commands take together, for as long as none of them starts, ends or is looked at. */
interface Totals {
  readonly foreground: CpuNeed;
  readonly all: CpuNeed;
  /** How many nobody has looked at. */
  readonly unseen: number;
  /** How many CPUs another command would get. */
  readonly fairShare: number;
  /** What they are still likely to take on top of what they have. */
  readonly growthBytes: number;
  readonly overtakingBytes: number;
  readonly takingMemory: number;
  /** One of them makes room when it ends, and does not run for as long as the session. */
  readonly endsMakeRoom: boolean;
}

interface CpuNeed {
  readonly commands: number;
  /** How many CPUs they use or wait for. The longer a command runs, the less it counts. */
  readonly wanted: number;
  /** The same whatever their age, where every command that is not quick counts for a part of a CPU at least. */
  readonly taken: number;
  /** How many CPUs those that nobody has looked at are likely to use. */
  readonly expected: number;
}

export class CommandAdmissionService extends Disposable implements ICommandAdmissionService {
  declare readonly _serviceBrand: undefined;

  private readonly uses = new CommandUses();
  private readonly running = new Set<RunningCommand>();
  private readonly runningByKind = new Map<string, Set<RunningCommand>>();
  private readonly waiting = new Set<WaitingCommand>();
  private knownTotals: Totals | undefined;
  private knownRooms: { readonly readAt: number; readonly rooms: readonly MemoryRoom[] } | undefined;
  /** How long the CPUs for commands had been idle when this was last read, and how many were idle until then. */
  private idle = { readAt: 0, totalMs: undefined as number | undefined, cpus: 0 };
  private startedLastAt = 0;
  private mostAtOnce = Number.POSITIVE_INFINITY;
  private busy = false;
  /** For how long this process had waited for a CPU when it last read that, and for which share of the time lately. */
  private cpuWait = { readAt: Number.NEGATIVE_INFINITY, totalMs: undefined as number | undefined, share: 0 };
  private looking = false;
  private lookedAt = 0;
  private nextLookAt = 0;
  private loggedLimits = false;
  private loggedAt = Number.NEGATIVE_INFINITY;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    @IConfigService private readonly config: IConfigService,
    @IBashParserService private readonly bashParser: IBashParserService,
    @ILogService private readonly log: ILogService,
    @IHostProcessService private readonly processes: IHostProcessService,
    private readonly host: CommandHost = thisMachine(),
  ) {
    super();
    this._register(toDisposable(() => {
      clearTimeout(this.timer);
      for (const { telling } of this.waiting) clearTimeout(telling);
    }));
  }

  async admit(request: CommandRequest): Promise<AdmittedCommand> {
    const { signal, readOnly, background } = request;
    signal.throwIfAborted();
    const command: Command = { ...commandKinds(this.bashParser, request.command), readOnly, background };
    const isNext = ![...this.waiting].some((other) => background || !other.background);
    if (request.fromUser || (isNext && this.canStart(command))) return this.start(command);
    if (this.canOvertake(command)) return this.start(command, true);
    return new Promise((resolve, reject) => {
      const leave = (): void => {
        clearTimeout(waiting.telling);
        signal.removeEventListener('abort', stop);
        this.waiting.delete(waiting);
      };
      const stop = (): void => {
        leave();
        reject(signal.reason as Error);
        this.startWaiting();
      };
      const waiting: WaitingCommand = {
        ...command,
        like: JSON.stringify([readOnly, background, command.kinds]),
        firstSince: undefined,
        telling: setTimeout(() => {
          this.logWait();
          request.onWait();
        }, TELL_AFTER_MS),
        start: (overtakes) => {
          leave();
          resolve(this.start(command, overtakes));
        },
      };
      signal.addEventListener('abort', stop, { once: true });
      this.waiting.add(waiting);
      this.startWaiting();
    });
  }

  private start(command: Command, overtook = false): AdmittedCommand {
    this.logLimits();
    const now = performance.now();
    if (this.running.size === 0) this.lookedAt = now;
    const quick = this.isQuick(command);
    const commandCpus = this.processes.agentCommandCpus;
    const seenCpus = this.shareFor(command);
    const share = commandCpus === undefined ? undefined : placeShare(loadOn(commandCpus.length, this.running), seenCpus);
    const cpus = commandCpus === undefined || share === undefined ? undefined : cpusIn(commandCpus, share);
    const running: RunningCommand = {
      ...command,
      startedAt: now,
      killsBefore: this.host.readOutOfMemoryKills(),
      quick,
      expectedAtStart: this.expectedBytes(command, seenCpus),
      wantedCpusAtStart: this.expectedCpus(command),
      seenCpus,
      share,
      formerCpus: new Set(),
      movedProcesses: new Set(),
      movedAt: now,
      overtook,
      pid: undefined,
      usedBytes: 0,
      peakBytes: 0,
      cpuMs: 0,
      wantedCpus: quick ? 0 : undefined,
      mostCpus: 0,
      wantedCpuMs: 0,
      seenMs: 0,
      calmMs: 0,
    };
    this.running.add(running);
    for (const kind of running.kinds) this.runningByKind.set(kind, (this.runningByKind.get(kind) ?? new Set()).add(running));
    this.forgetTotals();
    this.startedLastAt = now;
    if (!quick) this.busy = true;
    this.watch();
    return {
      cpus,
      started: (pid) => {
        running.pid = pid;
      },
      movedToBackground: () => {
        running.background = true;
        this.forgetTotals();
        this.startWaiting();
      },
      ended: (exitCode) => this.ended(running, exitCode),
    };
  }

  private ended(command: RunningCommand, exitCode: number | null): OutOfMemoryKill | undefined {
    if (!this.running.delete(command)) return undefined;
    for (const kind of command.kinds) {
      const others = this.runningByKind.get(kind);
      others?.delete(command);
      if (others?.size === 0) this.runningByKind.delete(kind);
    }
    this.forgetTotals();
    const quick = performance.now() - command.startedAt < QUICK_MS;
    // A large command that fails at once tells nothing about one that works.
    if (command.peakBytes > 0 || exitCode === 0 || (exitCode !== null && isLight(command))) {
      this.uses.learn(command.kinds, {
        peakBytes: command.peakBytes > 0 ? command.peakBytes : undefined,
        cpus: command.seenMs > 0 ? command.wantedCpuMs / command.seenMs : undefined,
        mostCpus: command.mostCpus,
        seenCpus: command.seenCpus,
        quick,
      });
    }
    const others = this.totals.takingMemory;
    const killed = exitCode !== null && KILLED_EXIT_CODES.has(exitCode) && this.host.readOutOfMemoryKills() > command.killsBefore;
    if (killed && others > 0) this.mostAtOnce = Math.min(this.mostAtOnce, Math.ceil(others / 2));
    else if (takesMemory(command)) this.mostAtOnce += RECOVERED_BY_EACH_END;
    this.startWaiting();
    if (!killed) return undefined;
    this.log.warn('the system killed a command for lack of memory', { usedMb: Math.round(command.usedBytes / MB), others });
    return { usedBytes: command.usedBytes === 0 ? undefined : command.usedBytes, alone: others === 0 };
  }

  private startWaiting(): void {
    this.look();
    // Nobody waits for those in the background, so they come last.
    this.startInTurn([...this.waiting].filter(({ background }) => !background), true);
    this.startInTurn([...this.waiting].filter(({ background }) => background), [...this.waiting].every(({ background }) => background));
    // Where one has no room, others like it have none either.
    const heldBack = new Set<string>();
    for (const command of this.waiting) {
      if (heldBack.has(command.like)) continue;
      if (this.canOvertake(command)) command.start(true);
      else heldBack.add(command.like);
    }
    this.watch();
  }

  private startInTurn(line: readonly WaitingCommand[], isNext: boolean): void {
    for (const first of line) {
      first.firstSince ??= performance.now();
      if (performance.now() - first.firstSince < LONGEST_WAIT_MS && !(isNext && this.canStart(first))) return;
      first.start(false);
    }
  }

  private canStart(command: Command): boolean {
    if (this.running.size === 0 || this.configuredReserveMb === 0) return true;
    if (this.rooms.length === 0) return true;
    return (this.isQuick(command) || this.cpuHasRoomFor(command)) && (command.readOnly || this.memoryHasRoomFor(command));
  }

  /** Small commands do not queue behind a large one. They take a part of the reserve, on which the large one does not count. */
  private canOvertake(command: Command): boolean {
    if (!this.isQuick(command) && !this.cpuHasRoomFor(command)) return false;
    if (command.readOnly) return true;
    const expectedBytes = this.expectedBytes(command);
    if (expectedBytes > NOTABLE) return false;
    const takenBytes = expectedBytes + this.totals.overtakingBytes;
    return this.rooms.every((room) => {
      const shareBytes = this.reserveOf(room) * SHARE_OF_RESERVE_FOR_SMALL;
      return takenBytes <= shareBytes && room.availableBytes - expectedBytes >= this.reserveOf(room) - shareBytes;
    });
  }

  private memoryHasRoomFor(command: Command): boolean {
    const { endsMakeRoom, takingMemory, growthBytes, overtakingBytes } = this.totals;
    if (!endsMakeRoom && (!command.background || !this.busy)) return true;
    if (takingMemory >= Math.floor(this.mostAtOnce)) return false;
    const neededBytes = growthBytes + this.expectedBytes(command);
    return this.rooms.every((room) => {
      const reserveBytes = this.reserveOf(room);
      return room.availableBytes + Math.min(overtakingBytes, reserveBytes * SHARE_OF_RESERVE_FOR_SMALL) - neededBytes >= reserveBytes;
    });
  }

  private cpuHasRoomFor(command: Command): boolean {
    const others = command.background ? this.totals.all : this.totals.foreground;
    if (others.commands === 0) return true;
    const expected = this.expectedCpus(command);
    // So many can always run. This process may wait because of another program, or have waited a moment ago, and a CPU would stand idle.
    if (others.taken + Math.max(LEAST_CPUS_COUNTED, expected) <= this.cpus) return true;

    const most = this.cpus * WANTED_FOR_EACH_CPU;
    const growth = this.running.size * LARGEST_GROWTH_BETWEEN_LOOKS;
    // Fewer at a time the closer the limit is, and none beyond it.
    if (this.totals.unseen >= Math.max(most, growth) * (1 - this.readCpuWaitShare() / LARGEST_SHARE_OF_TIME_WAITING_FOR_CPU)) return false;
    return others.expected + expected <= Math.max(most - others.wanted, (1 - others.wanted / most) * growth * CPUS_OF_NEW_KIND);
  }

  private readCpuWaitShare(): number {
    const now = performance.now();
    const elapsedMs = now - this.cpuWait.readAt;
    if (elapsedMs < LOOK_INTERVAL_MS) return this.cpuWait.share;
    const before = this.cpuWait;
    const totalMs = this.host.readCpuWaitMs();
    const share = totalMs === undefined || before.totalMs === undefined ? 0 : (totalMs - before.totalMs) / elapsedMs;
    // It counts at once and fades slowly, because this process has nothing to do now and then, and then does not wait either.
    this.cpuWait = { readAt: now, totalMs, share: Math.max(share, before.share * 0.5 ** (elapsedMs / CPU_WAIT_HALF_LIFE_MS)) };
    return this.cpuWait.share;
  }

  private get totals(): Totals {
    return this.knownTotals ??= this.addUp();
  }

  /** Read once for all decisions of a moment, because hundreds of commands can wait. */
  private get rooms(): readonly MemoryRoom[] {
    const now = performance.now();
    if (this.knownRooms === undefined || now - this.knownRooms.readAt >= ROOMS_INTERVAL_MS) this.knownRooms = { readAt: now, rooms: this.host.readMemory() };
    return this.knownRooms.rooms;
  }

  private forgetTotals(): void {
    this.knownTotals = undefined;
    this.knownRooms = undefined;
  }

  private addUp(): Totals {
    const foreground = { commands: 0, wanted: 0, taken: 0, expected: 0 };
    const all = { commands: 0, wanted: 0, taken: 0, expected: 0 };
    let unseen = 0;
    const needs: number[] = [];
    let growthBytes = 0;
    let overtakingBytes = 0;
    let takingMemory = 0;
    let endsMakeRoom = false;
    const now = performance.now();
    for (const command of this.running) {
      const isUnseen = command.wantedCpus === undefined;
      if (isUnseen) unseen += 1;
      const wanted = (command.wantedCpus ?? 0) * Math.min(1, COUNTS_IN_FULL_MS / (now - command.startedAt));
      const taken = command.wantedCpus ?? command.wantedCpusAtStart;
      for (const need of command.background ? [all] : [all, foreground]) {
        need.commands += 1;
        need.wanted += wanted;
        need.taken += command.quick ? taken : Math.max(LEAST_CPUS_COUNTED, taken);
        need.expected += isUnseen ? taken : 0;
      }
      needs.push(command.wantedCpus ?? Number.POSITIVE_INFINITY);
      const growth = this.growthOf(command);
      growthBytes += growth;
      if (command.overtook) overtakingBytes += command.usedBytes + growth;
      if (!takesMemory(command)) continue;
      takingMemory += 1;
      endsMakeRoom ||= !command.background;
    }
    return { foreground, all, unseen, fairShare: fairShare(needs, this.cpus), growthBytes, overtakingBytes, takingMemory, endsMakeRoom };
  }

  /** How many CPUs the command would get if it started now. */
  private shareFor(command: Command): number {
    if (this.processes.agentCommandCpus === undefined) return this.cpus;
    const cpus = wholeShare(this.totals.fairShare, this.cpus);
    return isLight(command) ? cpus : this.withinMemory(cpus, SMALLEST_SHARE, (size) => this.expectedBytes(command, size));
  }

  /** The most of these CPUs whose workers leave memory to other commands. */
  private withinMemory(cpus: number, fewest: number, bytesWith: (cpus: number) => number): number {
    if (this.rooms.length === 0) return cpus;
    const leftBytes = Math.min(...this.rooms.map((room) => room.availableBytes - this.reserveOf(room))) - this.totals.growthBytes;
    const mostBytes = this.running.size === 0 ? leftBytes : leftBytes * LARGEST_PART_OF_MEMORY;
    let size = cpus;
    while (size > fewest && bytesWith(size) > mostBytes) size = wholeShare(size / 2, this.cpus);
    return Math.min(cpus, Math.max(size, fewest));
  }

  private get cpus(): number {
    return Math.min(this.host.parallelism, this.processes.agentCommandCpus?.length ?? Number.POSITIVE_INFINITY);
  }

  private isQuick(command: Command): boolean {
    return command.kinds.every((kind) => {
      const quickRuns = this.uses.quickRunsOf(kind);
      if (isLight(command)) return quickRuns !== 0;
      return (quickRuns ?? 0) >= QUICK_RUNS_FOR_EACH && this.staysQuick(kind) && (this.uses.peakBytesOf(kind) ?? 0) <= NOTABLE;
    });
  }

  private staysQuick(kind: string): boolean {
    const running = this.runningByKind.get(kind);
    if ((running?.size ?? 0) >= (this.uses.quickRunsOf(kind) ?? 0) / QUICK_RUNS_FOR_EACH) return false;
    const [oldest] = running ?? [];
    return oldest === undefined || performance.now() - oldest.startedAt < QUICK_MS;
  }

  private expectedCpus(command: Command): number {
    const wanted = Math.max(...command.kinds.map((kind) => this.uses.cpusOf(kind) ?? CPUS_OF_NEW_KIND));
    return wanted <= Math.min(SMALLEST_SHARE, this.cpus) ? wanted : Math.min(this.shareFor(command), wanted);
  }

  private expectedBytes(command: Command, cpus = this.shareFor(command)): number {
    return Math.max(...command.kinds.map((kind) => this.expectedOfKind(kind, command, cpus)));
  }

  private expectedOfKind(kind: string, command: Command, cpus: number): number {
    const running = [...this.runningByKind.get(kind) ?? []];
    const takenBytes = Math.max(0, ...running.map(({ peakBytes, mostCpus, seenCpus }) => scaledTo(cpus, { bytes: peakBytes, mostCpus, seenCpus })));
    const knownBytes = this.uses.peakBytesWith(kind, cpus);
    if (knownBytes !== undefined) return Math.max(knownBytes, takenBytes);
    if (isLight(command) || this.staysQuick(kind)) return Math.max(SMALL, takenBytes);
    const workers = this.processes.agentCommandCpus === undefined ? SMALLEST_SHARE : Math.max(SMALLEST_SHARE, cpus);
    if (running.length === 0) return workers * FIRST_OF_NEW_KIND_PER_CPU;
    const calmMs = Math.max(...running.map((other) => other.calmMs));
    return Math.max(workers * MORE_OF_NEW_KIND_PER_CPU * shareAfterCalm(calmMs), takenBytes);
  }

  /** What a running command is still likely to take on top of what it has. */
  private growthOf({ kinds, usedBytes, expectedAtStart, calmMs, seenCpus, share }: RunningCommand): number {
    // A tool that runs keeps the workers it has. Only what starts after it sees the CPUs that the command got in the meantime.
    const cpus = kinds.length > 1 ? share?.size ?? this.cpus : seenCpus;
    const known = kinds.flatMap((kind) => this.uses.peakBytesWith(kind, cpus) ?? []);
    const allKnown = known.length === kinds.length;
    const expectedBytes = Math.max(...known, allKnown ? 0 : expectedAtStart);
    if (usedBytes > expectedBytes * OUTGROWN) return usedBytes * shareAfterCalm(calmMs);
    const leftBytes = Math.max(0, expectedBytes - usedBytes);
    return allKnown ? leftBytes : Math.max(leftBytes * shareAfterCalm(calmMs), ...known.map((bytes) => bytes - usedBytes));
  }

  private get configuredReserveMb(): number | undefined {
    return resolveAgentTaskConfig(this.config)?.commandMinAvailableMemoryMb;
  }

  private reserveOf({ totalBytes }: MemoryRoom): number {
    const configuredMb = this.configuredReserveMb;
    return configuredMb === undefined ? Math.min(totalBytes * RESERVE_SHARE, LARGEST_RESERVE) : configuredMb * MB;
  }

  private look(): void {
    const now = performance.now();
    if (this.looking || now < this.nextLookAt || now - this.lookedAt < LOOK_INTERVAL_MS) return;
    const worthIt = this.waiting.size > 0 || [...this.running].some(({ startedAt }) => now - startedAt >= LOOK_INTERVAL_MS);
    const leaders = new Set([...this.running].flatMap(({ pid }) => pid ?? []));
    if (!worthIt || leaders.size === 0 || this.rooms.length === 0) return;
    this.looking = true;
    void this.host.measureSessions(leaders).then((measured) => {
      this.looking = false;
      if (this._store.isDisposed) return;
      this.learnFrom(measured, now);
      this.startWaiting();
    }, (error: unknown) => {
      this.looking = false;
      this.nextLookAt = now + LONGEST_LOOK_INTERVAL_MS;
      this.log.warn('cannot tell what the running commands take', { error });
    });
  }

  private learnFrom({ uses, tookMs }: SessionUses, now: number): void {
    const elapsedMs = now - this.lookedAt;
    this.lookedAt = now;
    this.nextLookAt = now + tookMs / LARGEST_SHARE_OF_TIME_LOOKING;
    this.forgetTotals();
    let used = 0;
    for (const running of this.running) {
      const use = running.pid === undefined ? undefined : uses.get(running.pid);
      const sinceMs = Math.min(elapsedMs, now - running.startedAt);
      // It can have started while this look was under way.
      if (use === undefined || sinceMs <= 0) continue;
      const cpuMs = Math.max(0, use.cpuMs - running.cpuMs);
      running.wantedCpus = Math.min(running.share?.size ?? this.cpus, Math.max(use.runnable, cpuMs / sinceMs));
      running.mostCpus = Math.max(running.mostCpus, running.wantedCpus);
      used += cpuMs / sinceMs;
      running.wantedCpuMs += running.wantedCpus * sinceMs;
      running.seenMs += sinceMs;
      if (use.bytes > running.peakBytes + NOTABLE_GROWTH) running.calmMs = 0;
      else running.calmMs += use.working ? Math.min(cpuMs, sinceMs) : sinceMs;
      running.cpuMs = use.cpuMs;
      running.usedBytes = use.bytes;
      running.peakBytes = Math.max(running.peakBytes, use.bytes);
    }
    this.busy = used > BUSY_CPUS;
    this.widen(this.readIdleCpus());
    this.moveProcesses(uses);
  }

  /** How many CPUs were idle since the last look. Other programs use some too. */
  private readIdleCpus(): number {
    const { agentCommandCpus } = this.processes;
    if (agentCommandCpus === undefined) return 0;
    const now = performance.now();
    const before = this.idle;
    const totalMs = this.host.readIdleMs(agentCommandCpus);
    const cpus = totalMs === undefined || before.totalMs === undefined || now <= before.readAt ? 0 : Math.max(0, totalMs - before.totalMs) / (now - before.readAt);
    this.idle = { readAt: now, totalMs, cpus };
    return cpus;
  }

  /** CPUs that nobody uses go to the commands that could use more than they have. */
  private widen(idle: number): void {
    const commandCpus = this.processes.agentCommandCpus;
    if (commandCpus === undefined || idle < SMALLEST_SHARE) return;
    const now = performance.now();
    const load = loadOn(commandCpus.length, this.running);
    for (const running of this.running) {
      const { share, wantedCpus = 0 } = running;
      if (share === undefined || wantedCpus < share.size * COULD_USE_MORE_FROM || now - running.movedAt < STAYS_MS) continue;
      const size = this.withinMemory(wholeShare(wantedCpus + idle, commandCpus.length), share.size, (cpus) => this.expectedBytes(running, cpus) - running.usedBytes);
      if (size < share.size * WORTH_MOVING) continue;
      addLoad(load, running, -1);
      running.formerCpus.add(cpuList(cpusIn(commandCpus, share)));
      running.movedProcesses.clear();
      running.movedAt = now;
      running.share = placeShare(load, size);
      addLoad(load, running, 1);
    }
  }

  /** Processes that chose their own CPUs keep them. Those that start in the meantime are still where the command was. */
  private moveProcesses(uses: ReadonlyMap<number, SessionUse>): void {
    const commandCpus = this.processes.agentCommandCpus;
    for (const { pid, formerCpus, movedProcesses, share } of this.running) {
      if (commandCpus === undefined || pid === undefined || formerCpus.size === 0) continue;
      const left = (uses.get(pid)?.processes ?? []).filter((process) => formerCpus.has(process.cpus) && !movedProcesses.has(process.pid)).map((process) => process.pid);
      if (left.length === 0) continue;
      for (const process of left) movedProcesses.add(process);
      this.processes.moveProcesses?.(left, share === undefined ? commandCpus : cpusIn(commandCpus, share)).catch((error: unknown) => {
        this.log.warn('cannot give a command more CPUs', { error });
      });
    }
  }

  private watch(): void {
    clearTimeout(this.timer);
    if (this.running.size === 0) return;
    const now = performance.now();
    const calmIntervalMs = Math.min(Math.max((now - this.startedLastAt) / 4, LOOK_INTERVAL_MS), LONGEST_LOOK_INTERVAL_MS);
    this.timer = setTimeout(() => {
      this.startWaiting();
    }, Math.max(this.waiting.size > 0 ? LOOK_INTERVAL_MS : calmIntervalMs, this.nextLookAt - now));
    if (this.waiting.size === 0) this.timer.unref?.();
  }

  private logLimits(): void {
    if (this.loggedLimits) return;
    this.loggedLimits = true;
    this.log.info('commands of agents get what this machine has', {
      cpus: this.host.parallelism,
      cpusForCommands: this.cpus,
      memoryMb: this.rooms.map(({ totalBytes }) => Math.round(totalBytes / MB)),
      memoryKeptFreeMb: this.rooms.map((room) => Math.round(this.reserveOf(room) / MB)),
    });
  }

  private logWait(): void {
    const now = performance.now();
    if (now - this.loggedAt < LOG_INTERVAL_MS) return;
    this.loggedAt = now;
    this.log.info('commands wait for running ones', {
      running: this.running.size,
      waiting: this.waiting.size,
      cpus: this.cpus,
      wantedCpus: Math.round(this.totals.all.wanted),
      idleCpus: Math.round(this.idle.cpus),
      cpuWaitPercent: Math.round(this.cpuWait.share * 100),
      availableMb: this.rooms.map(({ availableBytes }) => Math.round(availableBytes / MB)),
    });
  }
}

function cpusIn(commandCpus: readonly number[], { start, size }: CpuShare): readonly number[] {
  return commandCpus.slice(start, start + size);
}

function isLight({ small, readOnly }: Command): boolean {
  return small || readOnly;
}

function takesMemory({ peakBytes, expectedAtStart }: RunningCommand): boolean {
  return Math.max(peakBytes, expectedAtStart) > NOTABLE;
}

function shareAfterCalm(calmMs: number): number {
  return 0.5 ** (calmMs / CALM_HALF_LIFE_MS);
}
