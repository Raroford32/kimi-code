import { until } from '@moonshot-ai/testkit/fixtures';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { IConfigService } from '#/app/config/config';
import { HostPressureService } from '#/features/swarm/app/hostPressureService';
import { cgroupMemory, openHostReader, type HostReading } from '#/features/swarm/app/hostReader';
import type { SwarmConfig } from '#/features/swarm/configSection';

import { stubLog } from '../../_base/log/stubs';

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const CALM: HostReading = {
  liveHeapPercent: 6,
  heapCollections: 1,
  memory: [{ availableBytes: 12 * GB, totalBytes: 16 * GB }],
  loopDelayMs: 1,
};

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
    const told: boolean[] = [];
    return {
      service,
      told,
      watch: () => service.watch((high) => told.push(high)),
      readers: () => open,
      configure: (next: SwarmConfig) => { config = next; },
      async reads(change: Partial<HostReading>): Promise<boolean[]> {
        reading = { ...CALM, heapCollections: reading.heapCollections, ...change };
        told.length = 0;
        await vi.advanceTimersByTimeAsync(1000);
        return [...told];
      },
    };
  }

  const memory = (availableBytes: number, totalBytes = 16 * GB) => ({ memory: [{ availableBytes, totalBytes }] });

  it.each([
    { what: 'the live heap', high: { liveHeapPercent: 70, heapCollections: 2 }, between: { liveHeapPercent: 65, heapCollections: 3 }, over: { liveHeapPercent: 59, heapCollections: 4 } },
    { what: 'free memory', high: memory(1.5 * GB), between: memory(2 * GB), over: memory(2.5 * GB) },
    { what: 'free memory on a large machine', high: memory(3.9 * GB, 512 * GB), between: memory(5 * GB, 512 * GB), over: memory(6.1 * GB, 512 * GB) },
    { what: 'the event loop', high: { loopDelayMs: 250 }, between: { loopDelayMs: 150 }, over: { loopDelayMs: 99 } },
  ])('of $what begins at its limit and ends only well before it', async ({ high, between, over }) => {
    const { watch, reads } = host();
    watch();
    expect(await reads(between)).toEqual([]);
    expect(await reads(high)).toEqual([true]);
    expect(await reads(between)).toEqual([true]);
    expect(await reads(over)).toEqual([false]);
    expect(await reads(between)).toEqual([]);
  });

  it('does not come from a heap full of garbage or from memory under the tightest of several limits that still has room', async () => {
    const { watch, reads } = host();
    watch();
    expect(await reads({ liveHeapPercent: undefined, heapCollections: 0 })).toEqual([]);
    expect(await reads({ memory: [{ availableBytes: 40 * GB, totalBytes: 64 * GB }, { availableBytes: 300 * MB, totalBytes: 2 * GB }] })).toEqual([]);
    expect(await reads({ memory: [{ availableBytes: 40 * GB, totalBytes: 64 * GB }, { availableBytes: 200 * MB, totalBytes: 2 * GB }] })).toEqual([true]);
  });

  it('is confirmed by each reading, but for the heap only by a new collection', async () => {
    const { watch, reads } = host();
    watch();
    expect(await reads({ liveHeapPercent: 80, heapCollections: 2 })).toEqual([true]);
    expect(await reads({ liveHeapPercent: 80, heapCollections: 2 })).toEqual([]);
    expect(await reads({ liveHeapPercent: 80, heapCollections: 3 })).toEqual([true]);
    expect(await reads({ liveHeapPercent: 80, heapCollections: 3, loopDelayMs: 900 })).toEqual([true]);
    expect(await reads({ liveHeapPercent: 80, heapCollections: 3, loopDelayMs: 900 })).toEqual([true]);
    expect(await reads({ liveHeapPercent: 80, heapCollections: 3 })).toEqual([]);
    expect(await reads({ liveHeapPercent: 20, heapCollections: 4 })).toEqual([false]);
  });

  it.each([
    { off: { maxHeapPercent: 0 }, reading: { liveHeapPercent: 99, heapCollections: 2 } },
    { off: { minAvailableMemoryMb: 0 }, reading: memory(0) },
    { off: { maxLoopDelayMs: 0 }, reading: { loopDelayMs: 60_000 } },
  ])('is not looked for when $off', async ({ off, reading }) => {
    const { watch, reads } = host(off);
    watch();
    expect(await reads(reading)).toEqual([]);
  });

  it('follows the limits the user set', async () => {
    const { watch, reads } = host({ maxHeapPercent: 40, minAvailableMemoryMb: 6000, maxLoopDelayMs: 50 });
    watch();
    expect(await reads({ liveHeapPercent: 41, heapCollections: 2 })).toEqual([true]);
    expect(await reads({ liveHeapPercent: 10, heapCollections: 3 })).toEqual([false]);
    expect(await reads(memory(5999 * MB))).toEqual([true]);
    expect(await reads(memory(9001 * MB))).toEqual([false]);
    expect(await reads({ loopDelayMs: 51 })).toEqual([true]);
  });

  it('ends at once when the user raises the limit that a running swarm waits for', async () => {
    const { watch, reads, configure } = host();
    watch();
    expect(await reads({ loopDelayMs: 300 })).toEqual([true]);
    configure({ maxLoopDelayMs: 1000 });
    expect(await reads({ loopDelayMs: 300 })).toEqual([false]);
    configure({ maxLoopDelayMs: 200 });
    expect(await reads({ loopDelayMs: 300 })).toEqual([true]);
    configure({ maxLoopDelayMs: 0 });
    expect(await reads({ loopDelayMs: 300 })).toEqual([false]);
  });

  it('is read only while a swarm runs, and a swarm that starts under pressure is told at once', async () => {
    const { service, watch, reads, readers, told } = host();
    expect([readers(), vi.getTimerCount()]).toEqual([0, 0]);
    const first = watch();
    expect([readers(), vi.getTimerCount()]).toEqual([1, 1]);
    await reads({ loopDelayMs: 500 });
    const second: boolean[] = [];
    const other = service.watch((high) => second.push(high));
    expect(second).toEqual([true]);
    first.dispose();
    told.length = 0;
    await reads({ loopDelayMs: 500 });
    expect([told, second, readers()]).toEqual([[], [true, true], 1]);
    other.dispose();
    expect([readers(), vi.getTimerCount()]).toEqual([0, 0]);
  });
});

describe('the readings of this machine', () => {
  it('see a blocked event loop, the memory that is left, and only the part of the heap that a full collection left behind', async () => {
    const reader = openHostReader();
    try {
      reader.read();
      const until250 = performance.now() + 250;
      while (performance.now() < until250);
      await new Promise((resolve) => setTimeout(resolve, 1));
      const blocked = reader.read();
      expect(blocked.loopDelayMs).toBeGreaterThan(50);
      if (process.platform !== 'darwin') {
        for (const { availableBytes, totalBytes } of blocked.memory) {
          expect(availableBytes).toBeGreaterThan(0);
          expect(availableBytes).toBeLessThanOrEqual(totalBytes);
        }
        expect(blocked.memory.length).toBeGreaterThan(0);
      }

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

describe('the memory left under cgroup limits', () => {
  const files = (contents: Record<string, string>) => (path: string) => contents[path];
  const own = '/sys/fs/cgroup/system.slice/kimi.service';

  it('counts cached files and directories as free, because the kernel gives them back when a process needs memory', () => {
    expect(cgroupMemory(files({
      '/proc/self/cgroup': '0::/system.slice/kimi.service\n',
      [`${own}/memory.max`]: '8589934592\n',
      [`${own}/memory.high`]: 'max\n',
      [`${own}/memory.current`]: '8000000000\n',
      [`${own}/memory.stat`]: 'anon 900000000\nfile 6000000000\nactive_file 2500000000\ninactive_file 3500000000\nslab_reclaimable 1000000000\nslab_unreclaimable 50000000\n',
    }))).toEqual([{ availableBytes: 8589934592 - 8000000000 + 6000000000 + 1000000000, totalBytes: 8589934592 }]);
  });

  it('includes limits of the groups above, and the point where the kernel slows a group down', () => {
    expect(cgroupMemory(files({
      '/proc/self/cgroup': '0::/user.slice/user-1000.slice/session-3.scope\n',
      '/sys/fs/cgroup/user.slice/user-1000.slice/session-3.scope/memory.max': 'max\n',
      '/sys/fs/cgroup/user.slice/user-1000.slice/session-3.scope/memory.high': 'max\n',
      '/sys/fs/cgroup/user.slice/user-1000.slice/session-3.scope/memory.current': '500\n',
      '/sys/fs/cgroup/user.slice/user-1000.slice/memory.max': '4000\n',
      '/sys/fs/cgroup/user.slice/user-1000.slice/memory.high': '3000\n',
      '/sys/fs/cgroup/user.slice/user-1000.slice/memory.current': '3500\n',
      '/sys/fs/cgroup/user.slice/user-1000.slice/memory.stat': 'active_file 100\ninactive_file 200\n',
    }))).toEqual([{ availableBytes: 0, totalBytes: 3000 }]);
  });

  it('is read the old way where cgroup v1 is mounted, also inside a container that does not see its own path', () => {
    expect(cgroupMemory(files({
      '/proc/self/cgroup': '12:cpu,cpuacct:/docker/abc\n5:memory:/docker/abc\n0::/\n',
      '/sys/fs/cgroup/memory/memory.limit_in_bytes': '1000\n',
      '/sys/fs/cgroup/memory/memory.usage_in_bytes': '900\n',
      '/sys/fs/cgroup/memory/memory.stat': 'cache 500\ntotal_active_file 100\ntotal_inactive_file 300\n',
    }))).toEqual([{ availableBytes: 500, totalBytes: 1000 }]);
  });

  it.each([
    ['there are no cgroups', {}],
    ['no group has a limit', { '/proc/self/cgroup': '0::/\n' }],
    ['the v1 limit is the largest number', {
      '/proc/self/cgroup': '5:memory:/\n',
      '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712\n',
      '/sys/fs/cgroup/memory/memory.usage_in_bytes': '900\n',
    }],
  ])('is not limited when %s', (_, contents) => {
    expect(cgroupMemory(files(contents))).toEqual([]);
  });
});
