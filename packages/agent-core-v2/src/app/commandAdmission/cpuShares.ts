const SMALLEST_SHARE = 8;
const COMMANDS_FOR_EACH_CPU = 2;
const IDLE_BELOW_CPUS = 0.1;

export interface CpuUser {
  /** The CPUs it may use. Undefined when these are all. */
  readonly cpus: readonly number[] | undefined;
  /** How many CPUs it uses or waits for. Undefined while nobody has looked. */
  readonly wantedCpus: number | undefined;
}

/**
 * How many CPUs the next command may use. Most build and test tools start one worker for each CPU that they see. With 128
 * CPUs, a hundred of them would start more than 12,000 workers, which take far more memory and get done later.
 */
export function shareOfNext(available: number, running: readonly CpuUser[]): number {
  const busy = running.filter(({ wantedCpus }) => wantedCpus === undefined || wantedCpus >= IDLE_BELOW_CPUS).length;
  return Math.min(available, wholeShares(COMMANDS_FOR_EACH_CPU * available / (busy + 1)));
}

/** The least busy ones for a share of this size. `cpus` lists those that share a cache next to each other. Undefined for all of them. */
export function placeShare(cpus: readonly number[], share: number, running: readonly CpuUser[]): readonly number[] | undefined {
  const size = wholeShares(share);
  if (size >= cpus.length) return undefined;
  const load = new Map<number, number>();
  for (const user of running) {
    for (const cpu of user.cpus ?? []) load.set(cpu, (load.get(cpu) ?? 0) + (user.wantedCpus ?? user.cpus!.length) / user.cpus!.length);
  }
  const loadOf = (candidate: readonly number[]): number => candidate.reduce((sum, cpu) => sum + (load.get(cpu) ?? 0), 0);
  const candidates = Array.from({ length: Math.ceil(cpus.length / size) }, (_, index) => {
    const start = Math.min(index * size, cpus.length - size);
    return cpus.slice(start, start + size);
  });
  return candidates.reduce((best, candidate) => (loadOf(candidate) < loadOf(best) ? candidate : best));
}

function wholeShares(cpus: number): number {
  return Math.ceil(cpus / SMALLEST_SHARE) * SMALLEST_SHARE;
}
