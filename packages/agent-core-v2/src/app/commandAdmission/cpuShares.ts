const SMALLEST_SHARE = 8;
const COMMANDS_FOR_EACH_CPU = 2;

/** Some neighbours in the list of all CPUs for commands. */
export interface CpuShare {
  readonly start: number;
  readonly size: number;
}

export interface CpuUser {
  /** Undefined when it may use all CPUs. */
  readonly share: CpuShare | undefined;
  /** How many CPUs it uses or waits for. Undefined while nobody has looked. */
  readonly wantedCpus: number | undefined;
}

/**
 * How many CPUs a command may use beside the others that work or wait. Most build and test tools start one worker for
 * each CPU that they see. With 128 CPUs, a hundred of them would start more than 12,000 workers, which take far more
 * memory and get done later.
 */
export function shareBeside(others: number, cpus: number): number {
  return Math.min(cpus, wholeShares(COMMANDS_FOR_EACH_CPU * cpus / (others + 1)));
}

/** The least busy neighbours among this many CPUs for a share of this size. Undefined for all of them. */
export function placeShare(cpus: number, size: number, running: Iterable<CpuUser>): CpuShare | undefined {
  const whole = wholeShares(size);
  if (whole >= cpus) return undefined;
  const load = new Float64Array(cpus);
  for (const { share, wantedCpus } of running) {
    if (share === undefined) continue;
    const perCpu = (wantedCpus ?? share.size) / share.size;
    for (let cpu = share.start; cpu < share.start + share.size; cpu += 1) load[cpu]! += perCpu;
  }
  let best: { readonly start: number; readonly load: number } | undefined;
  for (let next = 0; next < cpus; next += whole) {
    const start = Math.min(next, cpus - whole);
    const loadHere = load.subarray(start, start + whole).reduce((sum, perCpu) => sum + perCpu, 0);
    if (best === undefined || loadHere < best.load) best = { start, load: loadHere };
  }
  return best === undefined ? undefined : { start: best.start, size: whole };
}

function wholeShares(cpus: number): number {
  return Math.ceil(cpus / SMALLEST_SHARE) * SMALLEST_SHARE;
}
