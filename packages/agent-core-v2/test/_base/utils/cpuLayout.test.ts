import { availableParallelism } from 'node:os';

import { describe, expect, it } from 'vitest';

import { cpuList, readCpuLayout } from '#/_base/utils/cpuLayout';

interface Machine {
  readonly cpus: number;
  /** The CPUs of the core that this CPU belongs to. */
  readonly core: (cpu: number) => string;
  /** Undefined where the machine does not tell which CPUs share a cache. */
  readonly cache?: (cpu: number) => string;
  readonly allowed?: string;
  readonly online?: string;
  readonly ownCpu?: number;
}

const files = ({ cpus, core, cache, allowed, online, ownCpu = 0 }: Machine) => (path: string): string | undefined => {
  const all = `0-${String(cpus - 1)}`;
  if (path === '/proc/self/status') return `Name:\tnode\nCpus_allowed_list:\t${allowed ?? all}\nMems_allowed_list:\t0\n`;
  if (path === '/proc/self/stat') return `7 (node (web) 1) S ${Array.from({ length: 49 }, (_, index) => (index === 35 ? ownCpu : 0)).join(' ')}\n`;
  if (path === '/sys/devices/system/cpu/online') return `${online ?? all}\n`;
  const [, cpu, file] = /cpu(\d+)\/(.*)$/.exec(path) ?? [];
  if (file === 'topology/thread_siblings_list') return `${core(Number(cpu))}\n`;
  if (file === 'cache/index3/shared_cpu_list') return cache === undefined ? undefined : `${cache(Number(cpu))}\n`;
  return undefined;
};

/** Cores with two threads, whose numbers are half of all CPUs apart, and some cores to each L3 cache. */
const epyc = (cores: number, coresPerCache = 8): Machine => ({
  cpus: cores * 2,
  core: (cpu) => `${String(cpu % cores)},${String((cpu % cores) + cores)}`,
  cache: (cpu) => {
    const first = Math.floor((cpu % cores) / coresPerCache) * coresPerCache;
    const last = first + coresPerCache - 1;
    return `${String(first)}-${String(last)},${String(first + cores)}-${String(last + cores)}`;
  },
});

const range = (first: number, last: number): number[] => Array.from({ length: last - first + 1 }, (_, index) => first + index);

it.each([
  { what: '32 cores with two threads', machine: epyc(32), free: [0, 32] },
  { what: '48 cores with two threads, six to a cache', machine: epyc(48, 6), free: [0, 48] },
  { what: '48 virtual CPUs', machine: { cpus: 48, core: String }, free: [0, 1] },
  { what: '64 virtual CPUs', machine: { cpus: 64, core: String }, free: [0, 1] },
  { what: '64 cores with two threads', machine: epyc(64), free: [0, 1, 64, 65] },
])('on $what, commands get all CPUs but one or two whole cores', ({ machine, free }) => {
  const { commandCpus, keptFree } = readCpuLayout(machine.cpus, files(machine))!;
  expect(keptFree).toEqual(free);
  expect([...commandCpus, ...keptFree].toSorted((a, b) => a - b)).toEqual(range(0, machine.cpus - 1));
});

describe('on an EPYC 9575F with 64 cores and 128 threads', () => {
  it('two whole cores beside the main thread stay free, and eight neighbours are eight cores that share a cache', () => {
    const { commandCpus, keptFree } = readCpuLayout(128, files({ ...epyc(64), ownCpu: 77 }))!;
    expect(keptFree).toEqual([8, 13, 72, 77]);
    expect(commandCpus).toHaveLength(124);
    expect(commandCpus.slice(0, 32)).toEqual([...range(0, 7), ...range(64, 71), ...range(16, 23), ...range(80, 87)]);
    expect(commandCpus.slice(-12)).toEqual([9, 10, 11, 12, 14, 15, 73, 74, 75, 76, 78, 79]);
    expect(new Set([...commandCpus, ...keptFree]).size).toBe(128);
  });

  it('with two sockets, commands get all but four of the 256 CPUs', () => {
    const { commandCpus, keptFree } = readCpuLayout(256, files(epyc(128)))!;
    expect(keptFree).toEqual([0, 1, 128, 129]);
    expect(commandCpus).toHaveLength(252);
  });

  it('only the CPUs that this process may use count', () => {
    const { commandCpus, keptFree } = readCpuLayout(32, files({ ...epyc(64), allowed: '0-15,64-79', ownCpu: 3 }))!;
    expect(keptFree).toEqual([3, 67]);
    expect(cpuList([...commandCpus, ...keptFree])).toBe('0-15,64-79');
  });

  it('nothing stays free under a quota, because this process then waits on every CPU', () => {
    const { commandCpus, keptFree } = readCpuLayout(16, files(epyc(64)))!;
    expect([commandCpus.length, keptFree]).toEqual([128, []]);
  });
});

it.each([
  { what: 'a virtual machine that tells nothing about caches', machine: { cpus: 64, core: String }, parallelism: 64, free: [0, 1], first: [2, 3, 4, 5] },
  { what: 'threads of a core with neighbouring numbers', machine: { cpus: 32, core: (cpu: number) => (cpu % 2 === 0 ? `${String(cpu)}-${String(cpu + 1)}` : `${String(cpu - 1)}-${String(cpu)}`) }, parallelism: 32, free: [0, 1], first: [2, 4, 6, 8] },
  { what: 'every CPU with a cache of its own', machine: { cpus: 64, core: String, cache: String, ownCpu: 9 }, parallelism: 64, free: [0, 9], first: [1, 2, 3, 4] },
  { what: 'fewer than 32 CPUs', machine: epyc(8), parallelism: 16, free: [], first: [0, 1, 2, 3] },
  { what: 'CPUs that are switched off', machine: { ...epyc(64), online: '0-15' }, parallelism: 16, free: [], first: [0, 1, 2, 3] },
])('works with $what', ({ machine, parallelism, free, first }) => {
  const { commandCpus, keptFree } = readCpuLayout(parallelism, files(machine))!;
  expect([keptFree, commandCpus.slice(0, 4)]).toEqual([free, first]);
});

it('is unknown where the system does not tell', () => {
  expect(readCpuLayout(8, () => undefined)).toBeUndefined();
});

it.runIf(process.platform === 'linux')('finds the CPUs of this machine', () => {
  const { commandCpus, keptFree } = readCpuLayout()!;
  expect(commandCpus.length + keptFree.length).toBeGreaterThanOrEqual(availableParallelism());
});

it.each([
  [[3], '3'],
  [[65, 64, 0, 1, 2, 7], '0-2,7,64-65'],
])('writes %j as %j', (cpus, list) => {
  expect(cpuList(cpus)).toBe(list);
});
