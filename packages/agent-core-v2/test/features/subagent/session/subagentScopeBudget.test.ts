import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import { watchLiveHeap } from '#/_base/utils/processMemory';
import type { IdleScopePool } from '#/features/subagent/session/subagentScopeCachePool';
import { SubagentScopeBudgetService } from '#/features/subagent/session/subagentScopeCacheBudgetService';

const GB = 1024 ** 3;
const NEARLY_NOTHING = 1024 ** 2;
const OWN_GROUP = '/sys/fs/cgroup/kimi.slice/kimi.scope';
const GROUP_ABOVE = '/sys/fs/cgroup/kimi.slice';

const kernel = vi.hoisted(() => ({ freeBytes: 0, files: {} as Record<string, string> }));

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  freemem: () => kernel.freeBytes,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: (path: string, options: BufferEncoding) => kernel.files[path] ?? actual.readFileSync(path, options),
  };
});

interface Memory {
  readonly limitBytes: number;
  readonly dataBytes: number;
  readonly cachedFileBytes: number;
}

describe('the idle subagents a process keeps loaded', () => {
  let disposables: DisposableStore;
  let pool: IdleScopePool;
  let released: string[];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setImmediate', 'clearImmediate'] });
    disposables = new DisposableStore();
    released = [];
    kernel.freeBytes = 64 * GB;
    kernel.files = { '/proc/self/cgroup': '0::/kimi.slice/kimi.scope\n' };
    runsOn('linux');
    pool = disposables.add(new SubagentScopeBudgetService()).pool;
    for (const name of ['finished first', 'finished last']) {
      pool.add({
        agent: {},
        bytes: GB,
        evictable: () => true,
        evict: async () => {
          released.push(name);
          return true;
        },
        stalled: () => {},
      });
    }
  });

  afterEach(() => {
    disposables.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function runsOn(platform: NodeJS.Platform): void {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
  }

  function limitGroup(directory: string, { limitBytes, dataBytes, cachedFileBytes }: Memory): void {
    const usedBytes = dataBytes + cachedFileBytes;
    kernel.files[`${directory}/memory.max`] = `${String(limitBytes)}\n`;
    kernel.files[`${directory}/memory.current`] = `${String(usedBytes)}\n`;
    kernel.files[`${directory}/memory.stat`] = `anon ${String(dataBytes)}\nactive_file 0\ninactive_file ${String(cachedFileBytes)}\n`;
    // As Node reports it: for its own group only, with cached files counted as used.
    if (directory === OWN_GROUP) vi.spyOn(process, 'availableMemory').mockReturnValue(limitBytes - usedBytes);
  }

  async function collectGarbage(): Promise<void> {
    setFlagsFromString('--expose-gc');
    const collected = new Promise<void>((resolve) => {
      disposables.add(watchLiveHeap(() => {
        resolve();
      }));
    });
    (runInNewContext('gc') as () => void)();
    await collected;
    await vi.runAllTimersAsync();
  }

  it('stay when cached files fill the container, and go when data does', async () => {
    limitGroup(OWN_GROUP, { limitBytes: 8 * GB, dataBytes: GB, cachedFileBytes: 7 * GB - NEARLY_NOTHING });
    await collectGarbage();
    expect(released).toEqual([]);

    limitGroup(OWN_GROUP, { limitBytes: 8 * GB, dataBytes: 8 * GB - NEARLY_NOTHING, cachedFileBytes: 0 });
    await collectGarbage();
    expect(released).toEqual(['finished first']);
  });

  it.each<[string, () => void]>([
    ['the machine', () => {
      kernel.freeBytes = NEARLY_NOTHING;
    }],
    ['the group above the container', () => {
      limitGroup(GROUP_ABOVE, { limitBytes: 16 * GB, dataBytes: 16 * GB - NEARLY_NOTHING, cachedFileBytes: 0 });
    }],
  ])('go when %s runs out of memory, though the container has room', async (_, runOut) => {
    limitGroup(OWN_GROUP, { limitBytes: 8 * GB, dataBytes: GB, cachedFileBytes: 0 });
    runOut();
    await collectGarbage();
    expect(released).toEqual(['finished first']);
  });

  it('stay on macOS, which reports hardly any free memory at any time', async () => {
    runsOn('darwin');
    kernel.freeBytes = NEARLY_NOTHING;
    await collectGarbage();
    expect(released).toEqual([]);

    runsOn('linux');
    await collectGarbage();
    expect(released).toEqual(['finished first']);
  });
});
