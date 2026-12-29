import { readFileSync } from 'node:fs';
import { posix } from 'node:path';

export interface CgroupPaths {
  readonly membershipFile: string;
  readonly root: string;
}

const HOST_CGROUP: CgroupPaths = { membershipFile: '/proc/self/cgroup', root: '/sys/fs/cgroup' };

export function readOptionalFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

export function cgroupDirectories({ membershipFile, root }: CgroupPaths = HOST_CGROUP): string[] {
  const own = /^0::(\/.*)$/m.exec(readOptionalFile(membershipFile) ?? '')?.[1];
  if (own === undefined) return [];
  const directories: string[] = [];
  let current = posix.normalize(own);
  while (current !== '/') {
    directories.push(posix.join(root, current));
    current = posix.dirname(current);
  }
  return [...directories, root];
}

export function cgroupMemoryLimit(paths: CgroupPaths = HOST_CGROUP): number {
  const limits = cgroupDirectories(paths)
    .flatMap((directory) => ['memory.max', 'memory.high'].map((file) => readOptionalFile(posix.join(directory, file))))
    .map((text) => Number.parseInt(text ?? '', 10))
    .filter((limit) => Number.isFinite(limit));
  return Math.min(Number.POSITIVE_INFINITY, ...limits);
}
