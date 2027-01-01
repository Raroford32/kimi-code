import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';

type ReadFile = (path: string) => string | undefined;

const CPUS = '/sys/devices/system/cpu';

export interface CpuLayout {
  /** The CPUs for the commands of agents. Neighbours share a cache, and the threads of a core stand apart. */
  readonly commandCpus: readonly number[];
  /** Whole cores without commands, next to where the main thread of this process runs. Empty on small machines. */
  readonly keptFree: readonly number[];
}

/** Undefined where the system does not tell, which is everywhere but on Linux. */
export function readCpuLayout(parallelism = availableParallelism(), read: ReadFile = readText): CpuLayout | undefined {
  const allowed = cpusIn(/^Cpus_allowed_list:\s*(\S+)$/m.exec(read('/proc/self/status') ?? '')?.[1]);
  const online = new Set(cpusIn(read(`${CPUS}/online`)));
  const usable = new Set(allowed.filter((cpu) => online.has(cpu)));
  if (usable.size === 0) return undefined;
  const cores = groupsOf(usable, (cpu) => read(`${CPUS}/cpu${String(cpu)}/topology/thread_siblings_list`) ?? String(cpu));
  const groups = groupsOf(usable, (cpu) => read(`${CPUS}/cpu${String(cpu)}/cache/index3/shared_cpu_list`) ?? read(`${CPUS}/online`)!);
  const coresIn = (group: readonly number[]): (readonly number[])[] => cores.filter(([first]) => group.includes(first!));

  // Linux looks for an idle CPU only among those that share a cache with the last one, and not at all once they are
  // busy for 85% of the time. So the free cores have to be a good part of that group.
  const ownCpu = mainThreadCpu(read);
  const ownFirst = (list: readonly (readonly number[])[]): (readonly number[])[] => list.toSorted((a, b) => Number(b.includes(ownCpu)) - Number(a.includes(ownCpu)));
  const keptFree = new Set<number>();
  for (const core of ownFirst(groups).flatMap((group) => ownFirst(coresIn(group)))) {
    if (keptFree.size >= freeCpusOf(parallelism, usable.size)) break;
    for (const cpu of core) keptFree.add(cpu);
  }

  const commandGroups = groups.map((group) => {
    const members = coresIn(group);
    const threadOf = (cpu: number): number => members.find((core) => core.includes(cpu))!.indexOf(cpu);
    return group.filter((cpu) => !keptFree.has(cpu)).toSorted((a, b) => threadOf(a) - threadOf(b) || a - b);
  });
  // The incomplete group comes last, so that the others start at multiples of their size.
  return { commandCpus: commandGroups.toSorted((a, b) => b.length - a.length).flat(), keptFree: [...keptFree].toSorted((a, b) => a - b) };
}

/** As `taskset` takes them, such as `0-7,64-71`. */
export function cpuList(cpus: readonly number[]): string {
  const ranges: { first: number; last: number }[] = [];
  for (const cpu of cpus.toSorted((a, b) => a - b)) {
    const range = ranges.at(-1);
    if (range !== undefined && range.last === cpu - 1) range.last = cpu;
    else ranges.push({ first: cpu, last: cpu });
  }
  return ranges.map(({ first, last }) => (first === last ? String(first) : `${String(first)}-${String(last)}`)).join(',');
}

function mainThreadCpu(read: ReadFile): number {
  const stat = read('/proc/self/stat') ?? '';
  // The name of the program comes first and can contain spaces and parentheses.
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[36]);
}

/**
 * The main thread needs one, and the threads that collect garbage and access files need some now and then. With 64 CPUs,
 * four free ones would make a swarm that keeps all others busy take up to 5% longer.
 */
function freeCpusOf(parallelism: number, usable: number): number {
  // Under a quota, this process waits together with its commands, on whatever CPU it is.
  if (parallelism < usable || usable < 32) return 0;
  return usable < 128 ? 2 : 4;
}

function groupsOf(cpus: ReadonlySet<number>, listOf: (cpu: number) => string): (readonly number[])[] {
  const groups: number[][] = [];
  const known = new Set<number>();
  for (const cpu of cpus) {
    if (known.has(cpu)) continue;
    const group = [...new Set([cpu, ...cpusIn(listOf(cpu))])].filter((member) => cpus.has(member) && !known.has(member)).toSorted((a, b) => a - b);
    for (const member of group) known.add(member);
    groups.push(group);
  }
  return groups;
}

function cpusIn(list = ''): number[] {
  return list.trim().split(',').flatMap((range) => {
    const [first, last = first] = range.split('-').map((bound) => Number.parseInt(bound, 10));
    if (first === undefined || last === undefined || Number.isNaN(first + last)) return [];
    return Array.from({ length: last - first + 1 }, (_, index) => first + index);
  });
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}
