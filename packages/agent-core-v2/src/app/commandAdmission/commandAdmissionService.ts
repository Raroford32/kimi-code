import { availableParallelism } from 'node:os';

import { Disposable, toDisposable } from '#/_base/di/lifecycle';
import { ILogService } from '#/_base/log/log';
import { readCpuWaitMs } from '#/_base/utils/cpuWait';
import { readMemory, readOutOfMemoryKills, type MemoryRoom } from '#/_base/utils/processMemory';
import { IBashParserService } from '#/app/bashParser/bashParser';
import { IConfigService } from '#/app/config/config';
import { resolveAgentTaskConfig } from '#/features/task/agent/configSection';
import { IHostProcessService } from '#/os/interface/hostProcess';

import type { AdmittedCommand, CommandRequest, ICommandAdmissionService, OutOfMemoryKill } from './commandAdmission';
import { type CommandKinds, commandKinds } from './commandKinds';
import { CommandUses } from './commandUses';
import { type CpuUser, placeShare, shareOfNext } from './cpuShares';
import { SessionMeter, type SessionUses } from './sessionUse';

const MB = 1024 ** 2;

// New subagents of a swarm wait below 10%. Commands stop earlier, so that they do not hold back the swarm.
const RESERVE_SHARE = 0.15;
const LARGEST_RESERVE = 6144 * MB;
// Small commands do not queue behind a large one. Together, they may take this much of the reserve.
const SHARE_OF_RESERVE_FOR_SMALL = 0.25;
const SMALL = 32 * MB;
const NOTABLE = 64 * MB;

// Many subagents often start the same new command at once, before anybody knows what it takes. Then it is taken for a large build with a worker on each CPU.
const FIRST_OF_NEW_KIND_PER_CPU = 32 * MB;
const MORE_OF_NEW_KIND_PER_CPU = 256 * MB;
const FEWEST_WORKERS = 8;
const OUTGROWN = 1.25;

// The longer the running ones stay small, the less likely they are large builds. Otherwise a few long, idle commands would hold back all others.
// With less than 40 s, too many builds start while the first ones still download what they need, and the system kills some of them.
const CALM_HALF_LIFE_MS = 40_000;
const NOTABLE_GROWTH = 4 * MB;

// Commands are done sooner when a few of them share the CPUs than when all do, and with two threads for each CPU, none is idle while a thread waits for a disk.
const WANTED_FOR_EACH_CPU = 2;
const CPUS_OF_NEW_KIND = 2;
// However many commands only wait for something, the next ones of a new kind can be builds.
const NEW_CPUS_FOR_EACH_RUNNING = 0.5;
const LARGEST_SHARE_OF_TIME_WAITING_FOR_CPU = 0.1;
const CPU_WAIT_HALF_LIFE_MS = 3_000;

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
}

function thisMachine(): CommandHost {
  const meter = new SessionMeter();
  return {
    readMemory: () => (process.platform === 'linux' ? readMemory() : []),
    readOutOfMemoryKills,
    measureSessions: (leaders) => meter.measure(leaders),
    parallelism: availableParallelism(),
    readCpuWaitMs,
  };
}

interface Command extends CommandKinds {
  readonly readOnly: boolean;
  background: boolean;
}

interface WaitingCommand extends Command {
  readonly start: (overtakes: boolean) => void;
  readonly telling: ReturnType<typeof setTimeout>;
  firstSince: number | undefined;
}

interface RunningCommand extends Command, CpuUser {
  readonly startedAt: number;
  readonly killsBefore: number;
  readonly expectedAtStart: number;
  readonly wantedCpusAtStart: number;
  /** It started before a larger one that had waited for longer. */
  readonly overtook: boolean;
  pid: number | undefined;
  usedBytes: number;
  peakBytes: number;
  cpuMs: number;
  wantedCpus: number | undefined;
  wantedCpuMs: number;
  seenMs: number;
  /** For how long it had the chance to take more memory and did not. */
  calmMs: number;
}

export class CommandAdmissionService extends Disposable implements ICommandAdmissionService {
  declare readonly _serviceBrand: undefined;

  private readonly uses = new CommandUses();
  private readonly running = new Set<RunningCommand>();
  private readonly waiting = new Set<WaitingCommand>();
  private mostAtOnce = Number.POSITIVE_INFINITY;
  private busy = false;
  /** What the running commands did to the CPUs when they were last looked at. */
  private cpu = { waitedMs: undefined as number | undefined, waitShare: 0, used: 0, takenByOthers: false };
  private looking = false;
  private lookedAt = 0;
  private nextLookAt = 0;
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
    const now = performance.now();
    if (this.running.size === 0) {
      this.lookedAt = now;
      this.cpu.waitedMs = this.host.readCpuWaitMs();
    }
    const quick = this.isQuick(command);
    const others = [...this.running];
    const commandCpus = this.processes.agentCommandCpus;
    const running: RunningCommand = {
      ...command,
      startedAt: now,
      killsBefore: this.host.readOutOfMemoryKills(),
      expectedAtStart: this.expectedBytes(command),
      wantedCpusAtStart: this.expectedCpus(command),
      cpus: commandCpus === undefined ? undefined : placeShare(commandCpus, shareOfNext(this.cpus, others), others),
      overtook,
      pid: undefined,
      usedBytes: 0,
      peakBytes: 0,
      cpuMs: 0,
      wantedCpus: quick ? 0 : undefined,
      wantedCpuMs: 0,
      seenMs: 0,
      calmMs: 0,
    };
    this.running.add(running);
    if (!quick) this.busy = true;
    this.watch();
    return {
      cpus: running.cpus,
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
    const quick = performance.now() - command.startedAt < QUICK_MS;
    // A large command that fails at once tells nothing about one that works.
    if (command.peakBytes > 0 || exitCode === 0 || (exitCode !== null && isLight(command))) {
      this.uses.learn(command.kinds, {
        peakBytes: command.peakBytes > 0 ? command.peakBytes : undefined,
        cpus: command.seenMs > 0 ? command.wantedCpuMs / command.seenMs : undefined,
        quick,
      });
    }
    const others = [...this.running].filter(takesMemory).length;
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
    for (const command of this.waiting) if (this.canOvertake(command)) command.start(true);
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
    const rooms = this.host.readMemory();
    if (rooms.length === 0) return true;
    return (this.isQuick(command) || this.cpuHasRoomFor(command)) && (command.readOnly || this.memoryHasRoomFor(command, rooms));
  }

  /** Small commands do not queue behind a large one. They take a part of the reserve, on which the large one does not count. */
  private canOvertake(command: Command): boolean {
    if (!this.isQuick(command) && !this.cpuHasRoomFor(command)) return false;
    if (command.readOnly) return true;
    const expectedBytes = this.expectedBytes(command);
    if (expectedBytes > NOTABLE) return false;
    const takenBytes = expectedBytes + this.takenByOvertaking();
    return this.host.readMemory().every((room) => {
      const shareBytes = this.reserveOf(room) * SHARE_OF_RESERVE_FOR_SMALL;
      return takenBytes <= shareBytes && room.availableBytes - expectedBytes >= this.reserveOf(room) - shareBytes;
    });
  }

  private memoryHasRoomFor(command: Command, rooms: readonly MemoryRoom[]): boolean {
    const running = [...this.running];
    const endsMakeRoom = running.some((other) => takesMemory(other) && !other.background);
    if (!endsMakeRoom && (!command.background || !this.busy)) return true;
    if (running.filter(takesMemory).length >= Math.floor(this.mostAtOnce)) return false;
    const neededBytes = running.reduce((sum, other) => sum + this.growthOf(other), this.expectedBytes(command));
    const overtakingBytes = this.takenByOvertaking();
    return rooms.every((room) => {
      const reserveBytes = this.reserveOf(room);
      return room.availableBytes + Math.min(overtakingBytes, reserveBytes * SHARE_OF_RESERVE_FOR_SMALL) - neededBytes >= reserveBytes;
    });
  }

  private takenByOvertaking(): number {
    return [...this.running].reduce((sum, other) => sum + (other.overtook ? other.usedBytes + this.growthOf(other) : 0), 0);
  }

  /** What a command does to the CPUs shows only when it is looked at, so between two looks only some more may start. */
  private cpuHasRoomFor(command: Command): boolean {
    const others = [...this.running].filter(({ background }) => command.background || !background);
    if (others.length === 0) return true;
    let expected = this.expectedCpus(command);
    let wanted = 0;
    for (const other of others) {
      if (other.wantedCpus === undefined) expected += other.wantedCpusAtStart;
      // They would not get done any sooner without the new one, because something else takes the CPUs.
      else if (!this.cpu.takenByOthers) wanted += other.wantedCpus;
    }
    const most = this.cpus * WANTED_FOR_EACH_CPU;
    const room = Math.max(most - wanted, (1 - wanted / most) * this.running.size * NEW_CPUS_FOR_EACH_RUNNING);
    const commandsAreToBlame = this.cpu.used >= this.cpus / 2;
    return expected <= room * (commandsAreToBlame ? Math.max(0, 1 - this.cpu.waitShare / LARGEST_SHARE_OF_TIME_WAITING_FOR_CPU) : 1);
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
    const running = this.runningOf(kind);
    const endedBefore = performance.now() - QUICK_MS;
    return running.length < (this.uses.quickRunsOf(kind) ?? 0) / QUICK_RUNS_FOR_EACH && running.every(({ startedAt }) => startedAt > endedBefore);
  }

  private runningOf(kind: string): RunningCommand[] {
    return [...this.running].filter(({ kinds }) => kinds.includes(kind));
  }

  private expectedCpus({ kinds }: Command): number {
    return Math.max(...kinds.map((kind) => this.uses.cpusOf(kind) ?? CPUS_OF_NEW_KIND));
  }

  private expectedBytes(command: Command): number {
    return Math.max(...command.kinds.map((kind) => this.expectedOfKind(kind, isLight(command))));
  }

  private expectedOfKind(kind: string, light: boolean): number {
    const running = this.runningOf(kind);
    const takenBytes = Math.max(0, ...running.map(({ peakBytes }) => peakBytes));
    const knownBytes = this.uses.peakBytesOf(kind);
    if (knownBytes !== undefined) return Math.max(knownBytes, takenBytes);
    if (light || this.staysQuick(kind)) return Math.max(SMALL, takenBytes);
    const workers = Math.max(FEWEST_WORKERS, this.processes.agentCommandCpus === undefined ? this.cpus : shareOfNext(this.cpus, [...this.running]));
    if (running.length === 0) return workers * FIRST_OF_NEW_KIND_PER_CPU;
    const calmMs = Math.max(...running.map((command) => command.calmMs));
    return Math.max(workers * MORE_OF_NEW_KIND_PER_CPU * shareAfterCalm(calmMs), takenBytes);
  }

  /** What a running command is still likely to take on top of what it has. */
  private growthOf({ kinds, usedBytes, expectedAtStart, calmMs }: RunningCommand): number {
    const known = kinds.flatMap((kind) => this.uses.peakBytesOf(kind) ?? []);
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
    if (!worthIt || leaders.size === 0 || this.host.readMemory().length === 0) return;
    this.looking = true;
    const waitedMs = this.host.readCpuWaitMs();
    void this.host.measureSessions(leaders).then((measured) => {
      this.looking = false;
      if (this._store.isDisposed) return;
      this.learnFrom(measured, now, waitedMs);
      this.startWaiting();
    });
  }

  private learnFrom({ uses, tookMs }: SessionUses, now: number, waitedMs: number | undefined): void {
    const elapsedMs = now - this.lookedAt;
    this.lookedAt = now;
    this.nextLookAt = now + tookMs / LARGEST_SHARE_OF_TIME_LOOKING;
    let used = 0;
    let wanted = 0;
    for (const running of this.running) {
      const use = running.pid === undefined ? undefined : uses.get(running.pid);
      const sinceMs = Math.min(elapsedMs, now - running.startedAt);
      if (use === undefined || sinceMs <= 0) continue;
      const cpuMs = Math.max(0, use.cpuMs - running.cpuMs);
      used += cpuMs / sinceMs;
      running.wantedCpus = Math.max(use.runnable, cpuMs / sinceMs);
      wanted += running.wantedCpus;
      running.wantedCpuMs += running.wantedCpus * sinceMs;
      running.seenMs += sinceMs;
      if (use.bytes > running.peakBytes + NOTABLE_GROWTH) running.calmMs = 0;
      else running.calmMs += use.working ? Math.min(cpuMs, sinceMs) : sinceMs;
      running.cpuMs = use.cpuMs;
      running.usedBytes = use.bytes;
      running.peakBytes = Math.max(running.peakBytes, use.bytes);
    }
    this.busy = used > BUSY_CPUS;
    const waitShare = waitedMs === undefined || this.cpu.waitedMs === undefined ? 0 : (waitedMs - this.cpu.waitedMs) / elapsedMs;
    this.cpu = {
      waitedMs,
      // It counts at once and fades slowly, because this process has nothing to do now and then, and then does not wait either.
      waitShare: Math.max(waitShare, this.cpu.waitShare * 0.5 ** (elapsedMs / CPU_WAIT_HALF_LIFE_MS)),
      used,
      takenByOthers: used < Math.min(this.cpus, wanted) / 2,
    };
  }

  private watch(): void {
    clearTimeout(this.timer);
    if (this.running.size === 0) return;
    const now = performance.now();
    const youngestMs = now - Math.max(...[...this.running].map(({ startedAt }) => startedAt));
    const calmIntervalMs = Math.min(Math.max(youngestMs / 4, LOOK_INTERVAL_MS), LONGEST_LOOK_INTERVAL_MS);
    this.timer = setTimeout(() => {
      this.startWaiting();
    }, Math.max(this.waiting.size > 0 ? LOOK_INTERVAL_MS : calmIntervalMs, this.nextLookAt - now));
    if (this.waiting.size === 0) this.timer.unref?.();
  }

  private logWait(): void {
    const now = performance.now();
    if (now - this.loggedAt < LOG_INTERVAL_MS) return;
    this.loggedAt = now;
    this.log.info('commands wait for running ones', {
      running: this.running.size,
      waiting: this.waiting.size,
      cpus: this.cpus,
      wantedCpus: Math.round([...this.running].reduce((sum, { wantedCpus }) => sum + (wantedCpus ?? 0), 0)),
      cpuWaitPercent: Math.round(this.cpu.waitShare * 100),
      availableMb: this.host.readMemory().map(({ availableBytes }) => Math.round(availableBytes / MB)),
    });
  }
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
