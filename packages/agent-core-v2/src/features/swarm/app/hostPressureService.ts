import { toDisposable, type IDisposable } from '#/_base/di/lifecycle';
import { ILogService } from '#/_base/log/log';
import type { MemoryRoom } from '#/_base/utils/processMemory';
import { IntervalTimer } from '#/_base/utils/timer';
import { IConfigService } from '#/app/config/config';

import { resolveSwarmHostLimits, type SwarmHostLimits } from '../configSection';
import type { HostPressure, IHostPressureService } from './hostPressure';
import { openHostReader, type HostReader, type HostReading } from './hostReader';

const READ_INTERVAL_MS = 1000;
const DEFAULT_RESERVE_SHARE = 0.1;
const DEFAULT_RESERVE_MAX_BYTES = 4 * 1024 ** 3;
const BYTES_PER_MB = 1024 ** 2;

// Each check begins at its limit and ends well before it, so that a reading around the limit does not switch it all the time.
const HEAP_CLEAR_SHARE = 0.85;
const MEMORY_CLEAR_SHARE = 1.5;
const LOOP_DELAY_CLEAR_SHARE = 0.4;
const SUBAGENTS_CLEAR_SHARE = 0.95;

// The live heap tells too late how many subagents fit: hundreds of them start within seconds and grow for minutes. One with a history of 130,000 tokens held 3.2 MB, and what it holds grows with its history.
const GROWN_SUBAGENT_BYTES = 5 * BYTES_PER_MB;

// A pause of a server that has little to do otherwise, such as a garbage collection, does not come from too many subagents.
const LOOP_BUSY_PERCENT = 50;

type Check = 'heap' | 'memory' | 'subagents' | 'loopDelay';

interface Watcher {
  readonly tell: (pressure: HostPressure) => void;
  readonly countRunning: () => number;
}

export class HostPressureService implements IHostPressureService {
  declare readonly _serviceBrand: undefined;

  private readonly watchers = new Set<Watcher>();
  private readonly timer = new IntervalTimer({ unref: true });
  private readonly failing = new Set<Check>();
  private reader: HostReader | undefined;
  private seenCollections = 0;

  constructor(
    @IConfigService private readonly config: IConfigService,
    @ILogService private readonly log: ILogService,
    private readonly openReader: () => HostReader = openHostReader,
  ) {}

  watch(listener: (pressure: HostPressure) => void, countRunning: () => number): IDisposable {
    const watcher: Watcher = { tell: listener, countRunning };
    this.watchers.add(watcher);
    if (this.reader === undefined) this.start();
    else if (this.pressure !== 'none') listener(this.pressure);
    return toDisposable(() => {
      this.watchers.delete(watcher);
      if (this.watchers.size === 0) this.stop();
    });
  }

  private get running(): number {
    return [...this.watchers].reduce((sum, { countRunning }) => sum + countRunning(), 0);
  }

  private start(): void {
    this.reader = this.openReader();
    this.seenCollections = 0;
    this.timer.cancelAndSet(() => this.check(), READ_INTERVAL_MS);
    this.check();
  }

  private stop(): void {
    this.timer.cancel();
    this.reader?.dispose();
    this.reader = undefined;
    this.failing.clear();
  }

  private get pressure(): HostPressure {
    if (this.failing.has('heap') || this.failing.has('memory')) return 'full';
    if (this.failing.has('subagents')) return 'filling';
    return this.failing.has('loopDelay') ? 'slow' : 'none';
  }

  private check(): void {
    const reading = this.reader!.read();
    const before = this.pressure;
    const confirmed = this.update(reading, resolveSwarmHostLimits(this.config));
    const { pressure } = this;
    if (pressure !== 'none' && before === 'none') this.log.warn('swarm: the server is close to a limit, new subagents wait', this.describe(reading));
    if (pressure === 'none' && before !== 'none') this.log.info('swarm: the server has room again, new subagents start', this.describe(reading));
    if (pressure === before && !confirmed) return;
    for (const { tell } of this.watchers) tell(pressure);
  }

  private update(reading: HostReading, limits: SwarmHostLimits): boolean {
    const freshHeap = reading.heapCollections !== this.seenCollections;
    this.seenCollections = reading.heapCollections;
    const roomShare = Math.min(...reading.memory.map((room) => room.availableBytes / reserveOf(room, limits)));
    const heap = this.judge('heap', loadOf(reading.liveHeapPercent ?? 0, limits.maxHeapPercent), HEAP_CLEAR_SHARE);
    const memory = this.judge('memory', 1 / roomShare, 1 / MEMORY_CLEAR_SHARE);
    const grownPercent = ((this.running * GROWN_SUBAGENT_BYTES) / reading.heapLimitBytes) * 100;
    const subagents = this.judge('subagents', loadOf(grownPercent, limits.maxHeapPercent), SUBAGENTS_CLEAR_SHARE);
    const loopLoad = reading.loopBusyPercent < LOOP_BUSY_PERCENT ? 0 : loadOf(reading.loopDelayMs, limits.maxLoopDelayMs);
    const loopDelay = this.judge('loopDelay', loopLoad, LOOP_DELAY_CLEAR_SHARE);
    return (heap && freshHeap) || memory || subagents || loopDelay;
  }

  private judge(check: Check, load: number, clearBelow: number): boolean {
    if (load >= 1) this.failing.add(check);
    else if (load < clearBelow) this.failing.delete(check);
    return this.failing.has(check);
  }

  private describe({ liveHeapPercent, heapLimitBytes, memory, loopDelayMs, loopBusyPercent }: HostReading): Record<string, unknown> {
    return {
      checks: [...this.failing],
      running: this.running,
      heapLimitMb: Math.round(heapLimitBytes / BYTES_PER_MB),
      liveHeapPercent: liveHeapPercent === undefined ? undefined : Math.round(liveHeapPercent),
      availableMemoryMb: memory.map(({ availableBytes }) => Math.round(availableBytes / BYTES_PER_MB)),
      loopDelayMs: Math.round(loopDelayMs),
      loopBusyPercent: Math.round(loopBusyPercent),
    };
  }
}

function loadOf(value: number, limit: number): number {
  return limit === 0 ? 0 : value / limit;
}

function reserveOf({ totalBytes }: MemoryRoom, { minAvailableMemoryMb }: SwarmHostLimits): number {
  if (minAvailableMemoryMb !== undefined) return minAvailableMemoryMb * BYTES_PER_MB;
  return Math.min(totalBytes * DEFAULT_RESERVE_SHARE, DEFAULT_RESERVE_MAX_BYTES);
}
