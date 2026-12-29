import { readFileSync, readdirSync, readlinkSync } from 'node:fs';

import { TestkitError } from '#/errors';

export interface ProcessSample {
  readonly at: number;
  readonly rssMiB: number;
  readonly cpuMs: number;
  readonly mainCpuMs: number;
  readonly threads: number;
  readonly openFiles: number;
  readonly children: number;
  readonly childrenRssMiB: number;
  readonly machineCpuPct: number;
}

export interface TrackedProcess {
  readonly pid: number;
  readonly started: string;
  readonly command: string;
}

interface ProcessStat {
  readonly pid: number;
  readonly state: string;
  readonly parent: number;
  readonly cpuTicks: number;
  readonly threads: number;
  readonly started: string;
  readonly rssPages: number;
}

const TICK_MS = 10;
const PAGE_MIB = 4_096 / 1024 / 1024;
const LISTENING = '0A';

export class ProcessSampler {
  readonly samples: ProcessSample[] = [];
  readonly pid: number;
  private readonly seen = new Map<string, { readonly pid: number; readonly started: string }>();
  private machine = machineTicks();
  private timer: NodeJS.Timeout | undefined;
  private endedAt: number | undefined;

  constructor(pid: number) {
    if (process.platform !== 'linux') throw new TestkitError('The process sampler reads /proc, so it runs on Linux only');
    this.pid = pid;
  }

  get exitedAt(): number | undefined {
    return this.endedAt;
  }

  start(intervalMs: number): void {
    this.sample();
    this.timer = setInterval(() => this.sample(), intervalMs);
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  sample(): ProcessSample | undefined {
    const stat = statOf(this.pid);
    const main = statOf(this.pid, this.pid);
    const machine = machineTicks();
    const busy = machine.total === this.machine.total ? 0 : (100 * (machine.busy - this.machine.busy)) / (machine.total - this.machine.total);
    this.machine = machine;
    if (stat === undefined || main === undefined || stat.state === 'Z') {
      this.endedAt ??= epochNow();
      return undefined;
    }
    const children = descendants(this.pid);
    for (const child of children) {
      this.seen.set(`${child.pid}@${child.started}`, { pid: child.pid, started: child.started });
    }
    const sample: ProcessSample = {
      at: epochNow(),
      rssMiB: stat.rssPages * PAGE_MIB,
      cpuMs: stat.cpuTicks * TICK_MS,
      mainCpuMs: main.cpuTicks * TICK_MS,
      threads: stat.threads,
      openFiles: openFiles(this.pid),
      children: children.length,
      childrenRssMiB: children.reduce((total, child) => total + child.rssPages, 0) * PAGE_MIB,
      machineCpuPct: busy,
    };
    this.samples.push(sample);
    return sample;
  }

  running(command: string): number {
    return descendants(this.pid).filter(({ pid }) => commandOf(pid).includes(command)).length;
  }

  survivors(): readonly TrackedProcess[] {
    return [...this.seen.entries()].flatMap(([key, { pid, started }]) => {
      const stat = statOf(pid);
      return stat === undefined || stat.state === 'Z' || `${pid}@${stat.started}` !== key ? [] : [{ pid, started, command: commandOf(pid) }];
    });
  }
}

export function processesWithEnvironment(entry: string): readonly TrackedProcess[] {
  return processIds().flatMap((pid) => {
    const stat = statOf(pid);
    if (stat === undefined || stat.state === 'Z' || !(readProc(`/proc/${pid}/environ`)?.split('\0').includes(entry) ?? false)) return [];
    return [{ pid, started: stat.started, command: commandOf(pid) }];
  });
}

export function listeningProcess(port: number): number | undefined {
  const suffix = `:${port.toString(16).toUpperCase().padStart(4, '0')}`;
  const sockets = new Set(
    (readProc('/proc/net/tcp') ?? '')
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .flatMap((fields) => (fields[1]?.endsWith(suffix) === true && fields[3] === LISTENING ? [`socket:[${fields[9]}]`] : [])),
  );
  return processIds().find((pid) => fileLinks(pid).some((link) => sockets.has(link)));
}

function descendants(root: number): readonly ProcessStat[] {
  const children = new Map<number, ProcessStat[]>();
  for (const pid of processIds()) {
    const stat = statOf(pid);
    if (stat === undefined || stat.state === 'Z') continue;
    const siblings = children.get(stat.parent);
    if (siblings === undefined) children.set(stat.parent, [stat]);
    else siblings.push(stat);
  }
  const found = [...(children.get(root) ?? [])];
  for (const parent of found) found.push(...(children.get(parent.pid) ?? []));
  return found;
}

function statOf(pid: number, thread?: number): ProcessStat | undefined {
  const text = readProc(thread === undefined ? `/proc/${pid}/stat` : `/proc/${pid}/task/${thread}/stat`);
  if (text === undefined) return undefined;
  const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
  return {
    pid,
    state: fields[0]!,
    parent: Number(fields[1]),
    cpuTicks: Number(fields[11]) + Number(fields[12]),
    threads: Number(fields[17]),
    started: fields[19]!,
    rssPages: Number(fields[21]),
  };
}

function machineTicks(): { readonly busy: number; readonly total: number } {
  const fields = (readProc('/proc/stat') ?? '').split('\n', 1)[0]!.trim().split(/\s+/).slice(1, 9).map(Number);
  const total = fields.reduce((sum, value) => sum + value, 0);
  return { busy: total - (fields[3] ?? 0) - (fields[4] ?? 0), total };
}

function processIds(): readonly number[] {
  return readdirSync('/proc').flatMap((name) => (/^\d+$/.test(name) ? [Number(name)] : []));
}

function openFiles(pid: number): number {
  try {
    return readdirSync(`/proc/${pid}/fd`).length;
  } catch {
    return 0;
  }
}

function fileLinks(pid: number): readonly string[] {
  try {
    return readdirSync(`/proc/${pid}/fd`).flatMap((name) => {
      try {
        return [readlinkSync(`/proc/${pid}/fd/${name}`)];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

export function processName(pid: number): string {
  return (readProc(`/proc/${pid}/comm`) ?? '').trim();
}

function commandOf(pid: number): string {
  return (readProc(`/proc/${pid}/cmdline`) ?? '').replaceAll('\0', ' ').trim();
}

function readProc(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function epochNow(): number {
  return performance.timeOrigin + performance.now();
}
