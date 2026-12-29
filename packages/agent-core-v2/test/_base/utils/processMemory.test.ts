import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { until } from '@moonshot-ai/testkit/fixtures';
import { describe, expect, it } from 'vitest';

import { cgroupDirectories, cgroupMemory, readMemory, readOutOfMemoryKills, watchLiveHeap } from '#/_base/utils/processMemory';

const MB = 1024 ** 2;

const files = (contents: Readonly<Record<string, string>>) => (path: string) => contents[path];

describe('the memory left for this process', () => {
  it('is read from the machine, except on macOS, which does not say how much it can free', () => {
    const rooms = readMemory();
    expect(rooms.length > 0).toBe(process.platform !== 'darwin');
    for (const { availableBytes, totalBytes } of rooms) {
      expect(availableBytes).toBeGreaterThan(0);
      expect(availableBytes).toBeLessThanOrEqual(totalBytes);
    }
  });
});

describe('the memory left under cgroup limits', () => {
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

describe('the cgroup directories of this process', () => {
  it.each([
    { where: 'a service', membership: '0::/system.slice/kimi.service\n', directories: ['/sys/fs/cgroup/system.slice/kimi.service', '/sys/fs/cgroup/system.slice', '/sys/fs/cgroup'] },
    { where: 'a container that sees itself as the root', membership: '0::/\n', directories: ['/sys/fs/cgroup'] },
    { where: 'a container that the process was moved into from outside', membership: '0::/../../kimi\n', directories: ['/sys/fs/cgroup/kimi', '/sys/fs/cgroup'] },
    { where: 'a system that still keeps memory in cgroup v1', membership: '5:memory:/kimi\n1:name=systemd:/kimi\n0::/kimi\n', directories: ['/sys/fs/cgroup/memory/kimi', '/sys/fs/cgroup/memory'] },
    { where: 'a system without cgroups', membership: undefined, directories: [] },
  ])('lead from its own group up to the root in $where', ({ membership, directories }) => {
    expect(cgroupDirectories((path) => (path === '/proc/self/cgroup' ? membership : undefined))).toEqual(directories);
  });
});

describe('the processes killed for lack of memory', () => {
  const vmstat = { '/proc/vmstat': 'pgfault 12\noom_kill 9\ndrop_pagecache 0\n' };

  it.each([
    { where: 'the group of this process', kills: 2, contents: { ...vmstat, '/proc/self/cgroup': '0::/kimi\n', '/sys/fs/cgroup/kimi/memory.events': 'low 0\nhigh 0\nmax 31\noom 4\noom_kill 2\noom_group_kill 0\n' } },
    { where: 'the group of this process under cgroup v1', kills: 4, contents: { ...vmstat, '/proc/self/cgroup': '5:memory:/kimi\n', '/sys/fs/cgroup/memory/kimi/memory.oom_control': 'oom_kill_disable 0\nunder_oom 0\noom_kill 4\n' } },
    { where: 'the whole machine for the root group, which has no count of its own', kills: 9, contents: { ...vmstat, '/proc/self/cgroup': '0::/\n' } },
    { where: 'the whole machine without cgroups', kills: 9, contents: vmstat },
    { where: 'no place that says it', kills: 0, contents: {} },
  ])('are counted in $where', ({ kills, contents }) => {
    expect(readOutOfMemoryKills(files(contents))).toBe(kills);
  });
});

describe('the live heap', () => {
  it('is told after each full collection and leaves out garbage', async () => {
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc') as () => void;
    const readings: number[] = [];
    const watch = watchLiveHeap((liveBytes) => readings.push(liveBytes));
    const liveMb = async (): Promise<number> => {
      collect();
      return (await until('a reading', () => readings.pop())) / MB;
    };
    try {
      const before = await liveMb();
      const data = Array.from({ length: 500_000 }, (_, index) => ({ index }));
      const withData = await liveMb();
      data.length = 0;
      const inUse = process.memoryUsage().heapUsed / MB;
      const after = await liveMb();
      expect(withData - before).toBeGreaterThan(10);
      expect(inUse - after).toBeGreaterThan(10);
      expect(Math.abs(after - before)).toBeLessThan(5);
    } finally {
      watch.dispose();
    }
    const later: number[] = [];
    const stillWatching = watchLiveHeap((liveBytes) => later.push(liveBytes));
    collect();
    await until('the next collection to be told', () => later.length > 0);
    stillWatching.dispose();
    expect(readings).toEqual([]);
  });
});
