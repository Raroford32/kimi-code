import {
  type EventLoopFreeze,
  type IDisposable,
  type ILogService,
  readSystemPressure,
  type SystemPressure,
  watchEventLoopFreezes,
} from '@moonshot-ai/agent-core-v2';

const LONGER_THAN_MS = 500;
const REPORT_INTERVAL_MS = 10_000;

export type FreezeCause = 'own_work' | 'cpu_wait' | 'blocked' | 'garbage_collection';

export interface FreezeLogOptions {
  readonly log: Pick<ILogService, 'warn'>;
  readonly watch?: typeof watchEventLoopFreezes;
  readonly readPressure?: () => SystemPressure;
}

export class FreezeLog implements IDisposable {
  private watching: IDisposable | undefined;
  private unreported: EventLoopFreeze[] = [];
  private pause: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: FreezeLogOptions) {}

  start(): void {
    this.watching ??= (this.options.watch ?? watchEventLoopFreezes)(LONGER_THAN_MS, (freeze) => {
      this.unreported.push(freeze);
      if (this.pause === undefined) this.report();
    });
  }

  dispose(): void {
    this.watching?.dispose();
    clearTimeout(this.pause);
  }

  private report(): void {
    const freezes = this.unreported;
    this.unreported = [];
    this.pause = undefined;
    if (freezes.length === 0) return;
    const parts = causesOf(freezes);
    const pressure = (this.options.readPressure ?? readSystemPressure)();
    this.options.log.warn('the server did not respond for a while', {
      mostly: parts.toSorted(([, a], [, b]) => b - a)[0]![0],
      longest_ms: Math.round(Math.max(...freezes.map(({ ms }) => ms))),
      freezes: freezes.length,
      ...Object.fromEntries(parts.map(([cause, ms]) => [`${cause}_ms`, Math.round(ms)])),
      cpus: pressure.cpus,
      load: pressure.load,
      available_memory_mb: pressure.availableMemoryMb,
      machine_cpu_wait_percent: pressure.cpuWaitPercent,
      machine_memory_wait_percent: pressure.memoryWaitPercent,
      machine_disk_wait_percent: pressure.diskWaitPercent,
    });
    this.pause = setTimeout(() => {
      this.report();
    }, REPORT_INTERVAL_MS);
    this.pause.unref();
  }
}

function causesOf(freezes: readonly EventLoopFreeze[]): readonly (readonly [FreezeCause, number])[] {
  const total = (read: (freeze: EventLoopFreeze) => number | undefined): number => freezes.reduce((sum, freeze) => sum + (read(freeze) ?? 0), 0);
  return [
    ['own_work', total(({ workMs }) => workMs)],
    ['cpu_wait', total(({ cpuWaitMs }) => cpuWaitMs)],
    ['blocked', total(({ blockedMs }) => blockedMs)],
    ['garbage_collection', total(({ garbageCollectionMs }) => garbageCollectionMs)],
  ];
}
