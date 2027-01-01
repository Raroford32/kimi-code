import { until } from '@moonshot-ai/testkit/fixtures';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { IConfigService } from '#/app/config/config';
import type { HostPressure } from '#/features/swarm/app/hostPressure';
import { HostPressureService } from '#/features/swarm/app/hostPressureService';
import { openHostReader, type HostReading } from '#/features/swarm/app/hostReader';
import type { SwarmConfig } from '#/features/swarm/configSection';

import { stubLog } from '../../_base/log/stubs';

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const CALM: HostReading = {
  liveHeapPercent: 6,
  heapLimitBytes: 8 * GB,
  heapCollections: 1,
  memory: [{ availableBytes: 12 * GB, totalBytes: 16 * GB }],
  loopDelayMs: 1,
  loopBusyPercent: 60,
};

const WATCHES_LOOP: SwarmConfig = { maxLoopDelayMs: 250 };

describe('host pressure', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function host(initialConfig: SwarmConfig = {}) {
    let config = initialConfig;
    let reading = CALM;
    let open = 0;
    const service = new HostPressureService(
      { get: () => config } as unknown as IConfigService,
      stubLog(),
      () => {
        open += 1;
        return { read: () => reading, dispose: () => { open -= 1; } };
      },
    );
    const told: HostPressure[] = [];
    return {
      service,
      told,
      watch: (countRunning = () => 0) => service.watch((pressure) => told.push(pressure), countRunning),
      readers: () => open,
      configure: (next: SwarmConfig) => { config = next; },
      async reads(change: Partial<HostReading>): Promise<HostPressure[]> {
        reading = { ...CALM, heapCollections: reading.heapCollections, ...change };
        told.length = 0;
        await vi.advanceTimersByTimeAsync(1000);
        return [...told];
      },
    };
  }

  const memory = (availableBytes: number, totalBytes = 16 * GB) => ({ memory: [{ availableBytes, totalBytes }] });

  it.each([
    { what: 'the live heap', pressure: 'full', high: { liveHeapPercent: 70, heapCollections: 2 }, between: { liveHeapPercent: 65, heapCollections: 3 }, over: { liveHeapPercent: 59, heapCollections: 4 } },
    { what: 'free memory', pressure: 'full', high: memory(1.5 * GB), between: memory(2 * GB), over: memory(2.5 * GB) },
    { what: 'free memory on a large machine', pressure: 'full', high: memory(3.9 * GB, 512 * GB), between: memory(5 * GB, 512 * GB), over: memory(6.1 * GB, 512 * GB) },
    { what: 'the event loop', pressure: 'slow', high: { loopDelayMs: 250 }, between: { loopDelayMs: 150 }, over: { loopDelayMs: 99 } },
  ])('of $what begins at its limit and ends only well before it', async ({ pressure, high, between, over }) => {
    const { watch, reads } = host(WATCHES_LOOP);
    watch();
    expect(await reads(between)).toEqual([]);
    expect(await reads(high)).toEqual([pressure]);
    expect(await reads(between)).toEqual([pressure]);
    expect(await reads(over)).toEqual(['none']);
    expect(await reads(between)).toEqual([]);
  });

  it('does not come from a heap full of garbage or from memory under the tightest of several limits that still has room', async () => {
    const { watch, reads } = host();
    watch();
    expect(await reads({ liveHeapPercent: undefined, heapCollections: 0 })).toEqual([]);
    expect(await reads({ memory: [{ availableBytes: 40 * GB, totalBytes: 64 * GB }, { availableBytes: 300 * MB, totalBytes: 2 * GB }] })).toEqual([]);
    expect(await reads({ memory: [{ availableBytes: 40 * GB, totalBytes: 64 * GB }, { availableBytes: 200 * MB, totalBytes: 2 * GB }] })).toEqual(['full']);
  });

  it('is confirmed by each reading, but for the heap only by a new collection', async () => {
    const { watch, reads } = host(WATCHES_LOOP);
    watch();
    expect(await reads({ liveHeapPercent: 80, heapCollections: 2 })).toEqual(['full']);
    expect(await reads({ liveHeapPercent: 80, heapCollections: 2 })).toEqual([]);
    expect(await reads({ liveHeapPercent: 80, heapCollections: 3 })).toEqual(['full']);
    expect(await reads({ liveHeapPercent: 80, heapCollections: 3, loopDelayMs: 900 })).toEqual(['full']);
    expect(await reads({ liveHeapPercent: 80, heapCollections: 3, loopDelayMs: 900 })).toEqual(['full']);
    expect(await reads({ liveHeapPercent: 80, heapCollections: 3 })).toEqual([]);
    expect(await reads({ liveHeapPercent: 20, heapCollections: 4 })).toEqual(['none']);
  });

  it.each([
    { off: { maxHeapPercent: 0 }, reading: { liveHeapPercent: 99, heapLimitBytes: 1, heapCollections: 2 } },
    { off: { minAvailableMemoryMb: 0 }, reading: memory(0) },
    { off: { maxLoopDelayMs: 0 }, reading: { loopDelayMs: 60_000 } },
  ])('is not looked for when $off', async ({ off, reading }) => {
    const { watch, reads } = host(off);
    watch(() => 1);
    expect(await reads(reading)).toEqual([]);
  });

  it('does not come from a server that reacts late, unless the user sets a limit for that', async () => {
    const { watch, reads, configure } = host();
    watch();
    expect(await reads({ loopDelayMs: 60_000, loopBusyPercent: 100 })).toEqual([]);
    configure({ maxLoopDelayMs: 250 });
    expect(await reads({ loopDelayMs: 60_000, loopBusyPercent: 100 })).toEqual(['slow']);
  });

  it.each([
    { what: '512 GB of memory', reading: memory(100 * GB, 512 * GB) },
    { what: '64 GB of memory', reading: memory(6.5 * GB, 64 * GB) },
    { what: 'a heap that is two thirds full', reading: { liveHeapPercent: 66, heapCollections: 2 } },
  ])('does not come from a busy server with $what', async ({ reading }) => {
    const { watch, reads } = host();
    watch();
    for (let second = 0; second < 60; second += 1) expect(await reads({ ...reading, loopDelayMs: 2000, loopBusyPercent: 100 })).toEqual([]);
  });

  it.each([
    { heapLimitMb: 1024, fit: 143 },
    { heapLimitMb: 8192, fit: 1146 },
    { heapLimitMb: 131_072, fit: 18_350 },
  ])('keeps the subagents of all swarms at $fit, which will need the memory of a server that may use $heapLimitMb MB', async ({ heapLimitMb, fit }) => {
    const heapLimitBytes = heapLimitMb * MB;
    const { service, watch, reads } = host();
    let running = 0;
    watch(() => running);
    service.watch(() => {}, () => 10);
    const readsWith = (count: number): Promise<HostPressure[]> => {
      running = count - 10;
      return reads({ heapLimitBytes });
    };
    expect(await readsWith(fit)).toEqual([]);
    expect(await readsWith(fit + 1)).toEqual(['filling']);
    expect(await readsWith(fit - 1)).toEqual(['filling']);
    expect(await readsWith(Math.floor(fit * 0.9))).toEqual(['none']);
  });

  it('does not come from one pause of a server that has little else to do', async () => {
    const { watch, reads } = host(WATCHES_LOOP);
    watch();
    expect(await reads({ loopDelayMs: 300, loopBusyPercent: 35 })).toEqual([]);
    expect(await reads({ loopDelayMs: 500, loopBusyPercent: 52 })).toEqual(['slow']);
    expect(await reads({ loopDelayMs: 300, loopBusyPercent: 35 })).toEqual(['none']);
  });

  it('follows the limits the user set', async () => {
    const { watch, reads } = host({ maxHeapPercent: 40, minAvailableMemoryMb: 6000, maxLoopDelayMs: 50 });
    watch();
    expect(await reads({ liveHeapPercent: 41, heapCollections: 2 })).toEqual(['full']);
    expect(await reads({ liveHeapPercent: 10, heapCollections: 3 })).toEqual(['none']);
    expect(await reads(memory(5999 * MB))).toEqual(['full']);
    expect(await reads(memory(9001 * MB))).toEqual(['none']);
    expect(await reads({ loopDelayMs: 51 })).toEqual(['slow']);
  });

  it('ends at once when the user raises the limit that a running swarm waits for', async () => {
    const { watch, reads, configure } = host(WATCHES_LOOP);
    watch();
    expect(await reads({ loopDelayMs: 300 })).toEqual(['slow']);
    configure({ maxLoopDelayMs: 1000 });
    expect(await reads({ loopDelayMs: 300 })).toEqual(['none']);
    configure({ maxLoopDelayMs: 200 });
    expect(await reads({ loopDelayMs: 300 })).toEqual(['slow']);
    configure({ maxLoopDelayMs: 0 });
    expect(await reads({ loopDelayMs: 300 })).toEqual(['none']);
  });

  it('is read only while a swarm runs, and a swarm that starts under pressure is told at once', async () => {
    const { service, watch, reads, readers, told } = host(WATCHES_LOOP);
    expect([readers(), vi.getTimerCount()]).toEqual([0, 0]);
    const first = watch();
    expect([readers(), vi.getTimerCount()]).toEqual([1, 1]);
    await reads({ loopDelayMs: 500 });
    const second: HostPressure[] = [];
    const other = service.watch((pressure) => second.push(pressure), () => 0);
    expect(second).toEqual(['slow']);
    first.dispose();
    told.length = 0;
    await reads({ loopDelayMs: 500 });
    expect([told, second, readers()]).toEqual([[], ['slow', 'slow'], 1]);
    other.dispose();
    expect([readers(), vi.getTimerCount()]).toEqual([0, 0]);
  });
});

describe('the readings of this machine', () => {
  it('see a blocked event loop, the memory that is left, and only the part of the heap that a full collection left behind', async () => {
    const reader = openHostReader();
    try {
      reader.read();
      const blockedUntil = performance.now() + 250;
      while (performance.now() < blockedUntil);
      const frozen = await until('the frozen event loop to be measured', () => {
        const reading = reader.read();
        return reading.loopDelayMs > 200 ? reading : undefined;
      }, { intervalMs: 1 });
      expect(frozen.loopBusyPercent).toBeGreaterThan(90);
      expect(reader.read().memory.length > 0).toBe(process.platform !== 'darwin');

      const fill = (): unknown[] => Array.from({ length: 200_000 }, (_, index) => ({ index, text: String(index) }));
      const garbage: unknown[] = [];
      await until('a full collection', () => {
        garbage.push(fill());
        if (garbage.length > 20) garbage.length = 0;
        return reader.read().heapCollections > 0;
      }, { intervalMs: 1 });
      const { liveHeapPercent } = reader.read();
      expect(liveHeapPercent).toBeGreaterThan(0);
      expect(liveHeapPercent).toBeLessThan(100);
      garbage.push(fill());
      expect(reader.read().liveHeapPercent).toBe(liveHeapPercent);
    } finally {
      reader.dispose();
    }
  });
});
