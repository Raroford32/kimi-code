import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { TestkitError } from '#/errors';
import type { NodeCommand } from '#/fixtures/process';

export interface KernelKill {
  readonly command: string;
  readonly rssMiB: number;
}

export interface MemoryCgroup {
  readonly dir: string;
  kills(): readonly KernelKill[];
  events(): Readonly<Record<string, number>>;
  peakMiB(): number;
  remove(): void;
}

export const CGROUP_ENV = 'TESTKIT_CGROUP_DIR';
export const CGROUP_ENTRY_ENV = 'TESTKIT_CGROUP_ENTRY';

const CGROUP_ROOT = '/sys/fs/cgroup';
const ENTRY = join(import.meta.dirname, 'memory-cgroup-exec.ts');
const MIB = 1024 * 1024;
const KILLED = /^\[ *([\d.]+)\] Memory cgroup out of memory: Killed process \d+ \((.*?)\).*?anon-rss:(\d+)kB/gm;

export function memoryCgroup(name: string, limitMiB: number): MemoryCgroup {
  if (!existsSync(join(CGROUP_ROOT, 'cgroup.controllers'))) throw new TestkitError(`A memory limit needs cgroup v2 mounted at ${CGROUP_ROOT}`);
  const dir = join(CGROUP_ROOT, name);
  const since = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
  asRoot(`mkdir -p ${dir} && echo +memory > ${CGROUP_ROOT}/cgroup.subtree_control && echo ${limitMiB * MIB} > ${dir}/memory.max && (echo 0 > ${dir}/memory.swap.max || true)`);
  return {
    dir,
    kills: () => kernelKills(since),
    events: () => Object.fromEntries(readFileSync(join(dir, 'memory.events'), 'utf8').trim().split('\n').map((line) => [line.split(' ')[0]!, Number(line.split(' ')[1])])),
    peakMiB: () => Number(readFileSync(join(dir, 'memory.peak'), 'utf8')) / MIB,
    remove: () => {
      asRoot(`echo 1 > ${dir}/cgroup.kill; for attempt in $(seq 100); do rmdir ${dir} 2>/dev/null && exit 0; sleep 0.1; done; rmdir ${dir}`);
    },
  };
}

export function cgroupCommand(cgroup: MemoryCgroup, command: NodeCommand): NodeCommand {
  return { ...command, entry: ENTRY, env: { ...command.env, [CGROUP_ENV]: cgroup.dir, [CGROUP_ENTRY_ENV]: command.entry } };
}

function kernelKills(since: number): readonly KernelKill[] {
  return [...asRoot('dmesg').matchAll(KILLED)].filter(([, at]) => Number(at) >= since).map(([, , command, rssKiB]) => ({ command: command!, rssMiB: Number(rssKiB) / 1024 }));
}

export function asRoot(script: string): string {
  const command = process.getuid?.() === 0 ? ['sh', '-c', script] : ['sudo', '-n', 'sh', '-c', script];
  const result = spawnSync(command[0]!, command.slice(1), { encoding: 'utf8', maxBuffer: 64 * MIB });
  if (result.status !== 0) throw new TestkitError(`Could not set up the memory cgroup (${script}): ${result.stderr || String(result.error ?? result.status)}`);
  return result.stdout;
}
