import { describe, expect, it } from 'vitest';

import { sessionsShareCpuTime } from '#/os/backends/node-local/sessionShare';

const AUTOGROUPS = '/proc/sys/kernel/sched_autogroup_enabled';
const SESSION = '0::/user.slice/user-1000.slice/session-3.scope\n';

describe('whether Linux divides CPU time between sessions', () => {
  it.each<{ where: string; expected: boolean; contents: Readonly<Record<string, string>> }>([
    { where: 'in a login session without a cpu cgroup', expected: true, contents: { [AUTOGROUPS]: '1\n', '/proc/self/cgroup': SESSION } },
    { where: 'where that is turned off', expected: false, contents: { [AUTOGROUPS]: '0\n', '/proc/self/cgroup': SESSION } },
    { where: 'under a group with a cpu weight', expected: false, contents: { [AUTOGROUPS]: '1\n', '/proc/self/cgroup': SESSION, '/sys/fs/cgroup/user.slice/cpu.weight': '100\n' } },
    { where: 'in a container with a cpu weight', expected: false, contents: { [AUTOGROUPS]: '1\n', '/proc/self/cgroup': '0::/\n', '/sys/fs/cgroup/cpu.weight': '100\n' } },
    { where: 'in the root cpu group of cgroup v1', expected: true, contents: { [AUTOGROUPS]: '1\n', '/proc/self/cgroup': '5:memory:/kimi\n4:cpu,cpuacct:/\n' } },
    { where: 'in another cpu group of cgroup v1', expected: false, contents: { [AUTOGROUPS]: '1\n', '/proc/self/cgroup': '5:memory:/\n4:cpu,cpuacct:/docker/abc\n' } },
    { where: 'on a system that does not say', expected: false, contents: {} },
  ])('is $expected $where', ({ expected, contents }) => {
    expect(sessionsShareCpuTime((path) => contents[path])).toBe(expected);
  });
});
