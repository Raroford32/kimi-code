import { availableParallelism } from 'node:os';

import { Disposable, toDisposable } from '#/_base/di/lifecycle';
import { ILogService } from '#/_base/log/log';
import { readCpuWaitMs } from '#/_base/utils/cpuWait';
import { readMemory, readOutOfMemoryKills, type MemoryRoom } from '#/_base/utils/processMemory';
import { IBashParserService } from '#/app/bashParser/bashParser';
import { IConfigService } from '#/app/config/config';
import { resolveAgentTaskConfig } from '#/features/task/agent/configSection';

import { commandKinds } from './commandKinds';
import type { AdmittedCommand, CommandRequest, ICommandAdmissionService, OutOfMemoryKill } from './commandAdmission';
import { CommandUses } from './commandUses';
import { measureSessions, type SessionUse } from './sessionUse';

const MB = 1024 ** 2;

// New subagents of a swarm wait below 10%. Commands stop earlier, so that they do not hold back the swarm.
const RESERVE_SHARE = 0.15;
const LARGEST_RESERVE = 6144 * MB;

// Many subagents often start the same new command at once, before anybody knows what it takes. Then it is taken for a large build.
const FIRST_OF_NEW_KIND = 256 * MB;
const MORE_OF_NEW_KIND = 2048 * MB;
const OUTGROWN = 1.25;

// The longer the running ones stay small, the less likely they are large builds. Otherwise a few long, idle commands would hold back all others.
// With less than 40 s, too many builds start while the first ones still download what they need, and the system kills some of them.
const CALM_HALF_LIFE_MS = 40_000;
const NOTABLE_GROWTH = 4 * MB;

// Commands give way to this process, but hundreds of them together still take most of the CPU. More of them would then not get done any sooner.
const LARGEST_SHARE_OF_TIME_WAITING_FOR_CPU = 0.1;
const CPU_WAIT_HALF_LIFE_MS = 3_000;
const COMMANDS_PER_CORE_IN_ANY_CASE = 2;
const LARGEST_GROWTH_BETWEEN_LOOKS = 0.25;

const RECOVERED_BY_EACH_END = 0.5;
const BUSY_CORES = 0.5;
const LONGEST_WAIT_MS = 5 * 60_000;
const LOOK_INTERVAL_MS = 500;
const LONGEST_LOOK_INTERVAL_MS = 10_000;

// A look reads every process of the machine and blocks this one meanwhile: about 13 ms for 1,000 processes.
const LARGEST_SHARE_OF_TIME_LOOKING = 0.05;

const KILLED_EXIT_CODES = new Set([137, -1]);

export interface CommandHost {
  /** Empty where the memory of running commands cannot be measured. */
  readMemory(): readonly MemoryRoom[];
  readOutOfMemoryKills(): number;
  measureSessions(leaders: ReadonlySet<number>): ReadonlyMap<number, SessionUse>;
  readonly cores: number;
  readCpuWaitMs(): number | undefined;
}

const thisMachine: CommandHost = {
  readMemory: () => (process.platform === 'linux' ? readMemory() : []),
  readOutOfMemoryKills,
  measureSessions,
  cores: availableParallelism(),
  readCpuWaitMs,
};

interface Command {
  readonly kinds: readonly string[];
  background: boolean;
}

interface WaitingCommand extends Command {
  readonly start: () => void;
  firstSince: number | undefined;
}

interface RunningCommand extends Command {
  readonly startedAt: number;
  readonly killsBefore: number;
  readonly expectedAtStart: number;
  pid: number | undefined;
  usedBytes: number;
  peakBytes: number;
  cpuMs: number;
  /** For how long it had the chance to take more memory and did not. */
  calmMs: number;
}

export class CommandAdmissionService extends Disposable implements ICommandAdmissionService {
  declare readonly _serviceBrand: undefined;

  private readonly uses = new CommandUses();
  private readonly running = new Set<RunningCommand>();
  private readonly waiting = new Set<WaitingCommand>();
  private mostAtOnce = Number.POSITIVE_INFINITY;
  private lookedAt = 0;
  private lookTookMs = 0;
  private cpu = { lookedAt: Number.NEGATIVE_INFINITY, waitedMs: undefined as number | undefined, waitShare: 0, startedSince: 0 };
  private busy = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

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
    const { signal } = request;
    signal.throwIfAborted();
    const command = { kinds: request.readOnly ? [] : commandKinds(this.bashParser, request.command), background: request.background };
    const startsAtOnce = request.fromUser || command.kinds.length === 0;
    if (startsAtOnce || (this.waiting.size === 0 && this.canStart(command))) return this.start(command);
    return new Promise((resolve, reject) => {
      const stop = (): void => {
        this.waiting.delete(waiting);
        reject(signal.reason as Error);
        this.startWaiting();
      };
      const waiting: WaitingCommand = {
        ...command,
        firstSince: undefined,
        start: () => {
          signal.removeEventListener('abort', stop);
          this.waiting.delete(waiting);
          resolve(this.start(command));
        },
      };
      signal.addEventListener('abort', stop, { once: true });
      if (this.waiting.size === 0) this.log.info('commands wait for running ones', { running: this.running.size, cpuWaitPercent: Math.round(this.cpu.waitShare * 100), availableMb: this.host.readMemory().map(({ availableBytes }) => Math.round(availableBytes / MB)) });
      this.waiting.add(waiting);
      request.onWait();
      this.startWaiting();
    });
  }

  private start(command: Command): AdmittedCommand {
    const now = performance.now();
    if (this.running.size === 0) this.lookedAt = now;
    const running: RunningCommand = {
      ...command,
      startedAt: now,
      killsBefore: this.host.readOutOfMemoryKills(),
      expectedAtStart: this.expectedBytes(command.kinds),
      pid: undefined,
      usedBytes: 0,
      peakBytes: 0,
      cpuMs: 0,
      calmMs: 0,
    };
    if (command.kinds.length > 0) {
      this.cpu.startedSince += 1;
      this.running.add(running);
      this.busy = true;
      this.watch();
    }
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
    const heavy = this.running.delete(command);
    if (heavy && (command.peakBytes > 0 || exitCode === 0)) this.uses.learn(command.kinds, command.peakBytes);
    const others = this.running.size;
    const killed = exitCode !== null && KILLED_EXIT_CODES.has(exitCode) && this.host.readOutOfMemoryKills() > command.killsBefore;
    if (killed && others > 0) this.mostAtOnce = Math.min(this.mostAtOnce, Math.ceil(others / 2));
    else if (heavy) this.mostAtOnce += RECOVERED_BY_EACH_END;
    this.startWaiting();
    if (!killed) return undefined;
    this.log.warn('the system killed a command for lack of memory', { usedMb: Math.round(command.usedBytes / MB), others });
    return { usedBytes: command.usedBytes === 0 ? undefined : command.usedBytes, alone: others === 0 };
  }

  private startWaiting(): void {
    for (const first of this.waiting) {
      first.firstSince ??= performance.now();
      if (performance.now() - first.firstSince < LONGEST_WAIT_MS && !this.canStart(first)) break;
      first.start();
    }
    this.watch();
  }

  private canStart({ kinds, background }: Command): boolean {
    const rooms = this.host.readMemory();
    if (this.running.size === 0 || rooms.length === 0 || this.configuredReserveMb === 0) return true;
    const foregroundRuns = [...this.running].some((running) => !running.background);
    if (!foregroundRuns && (!background || !this.busy)) return true;
    if (this.running.size >= Math.floor(this.mostAtOnce) || !this.cpuHasRoom()) return false;
    this.look();
    let neededBytes = this.expectedBytes(kinds);
    for (const running of this.running) neededBytes += this.growthOf(running);
    return rooms.every((room) => room.availableBytes - neededBytes >= this.reserveOf(room));
  }

  /** What a command does to the CPU shows only after it started, so between two looks only some more may start, and fewer the closer the limit is. */
  private cpuHasRoom(): boolean {
    const now = performance.now();
    const elapsedMs = now - this.cpu.lookedAt;
    if (elapsedMs >= LOOK_INTERVAL_MS) {
      const waitedMs = this.host.readCpuWaitMs();
      const share = waitedMs === undefined || this.cpu.waitedMs === undefined ? 0 : (waitedMs - this.cpu.waitedMs) / elapsedMs;
      // It counts at once and fades slowly, because this process has nothing to do now and then, and then does not wait either.
      const waitShare = Math.max(share, this.cpu.waitShare * 0.5 ** (elapsedMs / CPU_WAIT_HALF_LIFE_MS));
      this.cpu = { lookedAt: now, waitedMs, waitShare, startedSince: 0 };
    }
    const { cores } = this.host;
    if (this.cpu.waitedMs === undefined || this.running.size < cores * COMMANDS_PER_CORE_IN_ANY_CASE) return true;
    const room = 1 - this.cpu.waitShare / LARGEST_SHARE_OF_TIME_WAITING_FOR_CPU;
    return this.cpu.startedSince < room * Math.max(cores, this.running.size * LARGEST_GROWTH_BETWEEN_LOOKS);
  }

  private expectedBytes(kinds: readonly string[]): number {
    return Math.max(0, ...kinds.map((kind) => this.uses.of(kind) ?? this.expectedOfNewKind(kind)));
  }

  private expectedOfNewKind(kind: string): number {
    const running = [...this.running].filter(({ kinds }) => kinds.includes(kind));
    if (running.length === 0) return FIRST_OF_NEW_KIND;
    const calmMs = Math.max(...running.map((command) => command.calmMs));
    return Math.max(MORE_OF_NEW_KIND * shareAfterCalm(calmMs), ...running.map(({ peakBytes }) => peakBytes));
  }

  /** What a running command is still likely to take on top of what it has. */
  private growthOf({ kinds, usedBytes, expectedAtStart, calmMs }: RunningCommand): number {
    const known = kinds.flatMap((kind) => this.uses.of(kind) ?? []);
    const growthTo = (expectedBytes: number): number =>
      usedBytes > expectedBytes * OUTGROWN ? usedBytes : Math.max(0, expectedBytes - usedBytes);
    if (known.length === kinds.length) return growthTo(Math.max(...known));
    return Math.max(growthTo(Math.max(expectedAtStart, ...known)) * shareAfterCalm(calmMs), ...known.map((bytes) => bytes - usedBytes));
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
    const elapsedMs = now - this.lookedAt;
    const leaders = new Set([...this.running].flatMap(({ pid }) => pid ?? []));
    const intervalMs = Math.max(LOOK_INTERVAL_MS, this.lookTookMs / LARGEST_SHARE_OF_TIME_LOOKING);
    if (elapsedMs < intervalMs || leaders.size === 0 || this.host.readMemory().length === 0) return;
    this.lookedAt = now;
    const uses = this.host.measureSessions(leaders);
    this.lookTookMs = performance.now() - now;
    let cpuMs = 0;
    for (const running of this.running) {
      const use = running.pid === undefined ? undefined : uses.get(running.pid);
      if (use === undefined) continue;
      const tookMs = Math.max(0, use.cpuMs - running.cpuMs);
      cpuMs += tookMs;
      const sinceMs = Math.min(elapsedMs, now - running.startedAt);
      if (use.bytes > running.peakBytes + NOTABLE_GROWTH) running.calmMs = 0;
      else running.calmMs += use.working ? Math.min(tookMs, sinceMs) : sinceMs;
      running.cpuMs = use.cpuMs;
      running.usedBytes = use.bytes;
      running.peakBytes = Math.max(running.peakBytes, use.bytes);
    }
    this.busy = cpuMs > elapsedMs * BUSY_CORES;
  }

  private watch(): void {
    clearTimeout(this.timer);
    if (this.running.size === 0) return;
    const youngestMs = performance.now() - Math.max(...[...this.running].map(({ startedAt }) => startedAt));
    const calmIntervalMs = Math.min(Math.max(youngestMs / 4, LOOK_INTERVAL_MS), LONGEST_LOOK_INTERVAL_MS);
    this.timer = setTimeout(() => {
      this.look();
      this.startWaiting();
    }, this.waiting.size > 0 ? LOOK_INTERVAL_MS : calmIntervalMs);
    if (this.waiting.size === 0) this.timer.unref?.();
  }
}

function shareAfterCalm(calmMs: number): number {
  return 0.5 ** (calmMs / CALM_HALF_LIFE_MS);
}
