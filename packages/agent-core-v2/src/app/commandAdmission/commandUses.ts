const MB = 1024 ** 2;
const KEPT_PEAKS = 8;
const KEPT_KINDS = 1000;

// What a tool takes beside its workers is worth about as much as this many of them.
const WORKERS_WORTH_THE_REST = 4;
const USED_ALL_FROM = 0.75;
// Until a kind has run with about as few CPUs, one of its workers may take this much.
const LARGE_WORKER = 256 * MB;

export interface CommandRun {
  /** The most memory it took. Undefined when it ended before anybody looked at it. */
  readonly peakBytes: number | undefined;
  /** How many CPUs it kept busy or waited for, on average. */
  readonly cpus: number | undefined;
  /** How many it did at its busiest moment. */
  readonly mostCpus: number;
  /** How many it saw when it started. */
  readonly seenCpus: number;
  readonly quick: boolean;
}

interface Peak {
  readonly bytes: number;
  readonly mostCpus: number;
  readonly seenCpus: number;
}

interface KindUse {
  readonly peaks: readonly Peak[];
  /** Of commands that also ran something else, which may have taken most of it. */
  readonly sharedPeaks: readonly Peak[];
  readonly cpus: number | undefined;
  readonly quickRuns: number;
}

const UNUSED: KindUse = { peaks: [], sharedPeaks: [], cpus: undefined, quickRuns: 0 };

/** What earlier commands of each kind took. */
export class CommandUses {
  private readonly uses = new Map<string, KindUse>();

  /** The most memory that one of the last commands of this kind took. Undefined when none of them was measured. */
  peakBytesOf(kind: string): number | undefined {
    const peaks = this.peaksOf(kind);
    return peaks.length === 0 ? undefined : Math.max(...peaks.map(({ bytes }) => bytes));
  }

  /** The same for a command that sees this many CPUs. */
  peakBytesWith(kind: string, cpus: number): number | undefined {
    const peaks = this.peaksOf(kind);
    if (peaks.length === 0) return undefined;
    const similar = peaks.filter(({ mostCpus }) => mostCpus <= cpus * 2);
    if (similar.length > 0) return Math.max(...similar.map((peak) => scaledTo(cpus, peak)));
    return Math.max(...peaks.map((peak) => Math.max(scaledTo(cpus, peak), Math.min(peak.bytes, cpus * LARGE_WORKER))));
  }

  cpusOf(kind: string): number | undefined {
    return this.uses.get(kind)?.cpus;
  }

  /** How many of the last commands of this kind in a row were quick. Undefined for a new kind. */
  quickRunsOf(kind: string): number | undefined {
    return this.uses.get(kind)?.quickRuns;
  }

  learn(kinds: readonly string[], { peakBytes, cpus, mostCpus, seenCpus, quick }: CommandRun): void {
    const alone = kinds.length === 1;
    for (const kind of kinds) {
      const use = this.uses.get(kind) ?? UNUSED;
      const peaksWith = (peaks: readonly Peak[]): readonly Peak[] =>
        (peakBytes === undefined ? peaks : [...peaks, { bytes: peakBytes, mostCpus, seenCpus }].slice(-KEPT_PEAKS));
      this.uses.delete(kind);
      this.uses.set(kind, {
        peaks: alone ? peaksWith(use.peaks) : use.peaks,
        sharedPeaks: alone ? use.sharedPeaks : peaksWith(use.sharedPeaks),
        cpus: cpus === undefined || use.cpus === undefined ? cpus ?? use.cpus : (cpus + use.cpus) / 2,
        quickRuns: quick ? use.quickRuns + 1 : alone ? 0 : use.quickRuns,
      });
    }
    for (const oldest of this.uses.keys()) {
      if (this.uses.size <= KEPT_KINDS) return;
      this.uses.delete(oldest);
    }
  }

  private peaksOf(kind: string): readonly Peak[] {
    const { peaks, sharedPeaks } = this.uses.get(kind) ?? UNUSED;
    return peaks.length > 0 ? peaks : sharedPeaks;
  }
}

/** Tools that used all CPUs they saw start as many workers as they see. The others keep the ones they had, where these fit. */
export function scaledTo(cpus: number, { bytes, mostCpus, seenCpus }: Peak): number {
  const workers = mostCpus >= seenCpus * USED_ALL_FROM ? cpus : Math.min(mostCpus, cpus);
  return (bytes * (workers + WORKERS_WORTH_THE_REST)) / (mostCpus + WORKERS_WORTH_THE_REST);
}
