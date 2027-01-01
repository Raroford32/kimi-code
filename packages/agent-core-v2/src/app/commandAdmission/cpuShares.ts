export const SMALLEST_SHARE = 8;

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
 * How many CPUs a command gets that could use all of them, beside others that can use this many. Each gets the same, and
 * what one cannot use goes to the others.
 *
 * Most build and test tools start one worker for each CPU that they see when they start. With 128 CPUs, a hundred of
 * them would start more than 12,000 workers, which take far more memory and get done later. With too few CPUs, a tool
 * keeps too few workers, even when all others have ended.
 */
export function fairShare(needs: readonly number[], cpus: number): number {
  let left = cpus;
  for (const [index, need] of needs.toSorted((a, b) => a - b).entries()) {
    const each = left / (needs.length - index + 1);
    if (need >= each) return each;
    left -= need;
  }
  return left;
}

export function wholeShare(cpus: number, most: number): number {
  return Math.min(most, Math.max(SMALLEST_SHARE, Math.ceil(cpus / SMALLEST_SHARE) * SMALLEST_SHARE));
}

/** How busy the running commands keep each of this many CPUs. */
export function loadOn(cpus: number, running: Iterable<CpuUser>): Float64Array {
  const load = new Float64Array(cpus);
  for (const user of running) addLoad(load, user, 1);
  return load;
}

export function addLoad(load: Float64Array, { share, wantedCpus }: CpuUser, times: 1 | -1): void {
  if (share === undefined) return;
  const perCpu = ((wantedCpus ?? share.size) / share.size) * times;
  for (let cpu = share.start; cpu < share.start + share.size; cpu += 1) load[cpu]! += perCpu;
}

/** The least busy neighbours for a share of this size. Undefined for all CPUs. */
export function placeShare(load: Float64Array, size: number): CpuShare | undefined {
  const whole = wholeShare(size, load.length);
  if (whole >= load.length) return undefined;
  let best: { readonly start: number; readonly load: number } | undefined;
  for (let next = 0; next < load.length; next += whole) {
    const start = Math.min(next, load.length - whole);
    const loadHere = load.subarray(start, start + whole).reduce((sum, perCpu) => sum + perCpu, 0);
    if (best === undefined || loadHere < best.load) best = { start, load: loadHere };
  }
  return best === undefined ? undefined : { start: best.start, size: whole };
}
