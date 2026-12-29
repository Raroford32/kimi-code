const KEPT_PEAKS = 8;
const KEPT_KINDS = 1000;

export interface CommandRun {
  /** The most memory it took. Undefined when it ended before anybody looked at it. */
  readonly peakBytes: number | undefined;
  /** How many CPUs it kept busy or waited for, on average. */
  readonly cpus: number | undefined;
  readonly quick: boolean;
}

interface KindUse {
  readonly peaks: readonly number[];
  /** Of commands that also ran something else, which may have taken most of it. */
  readonly sharedPeaks: readonly number[];
  readonly cpus: number | undefined;
  readonly quickRuns: number;
}

const UNUSED: KindUse = { peaks: [], sharedPeaks: [], cpus: undefined, quickRuns: 0 };

/** What earlier commands of each kind took. */
export class CommandUses {
  private readonly uses = new Map<string, KindUse>();

  /** The most memory that one of the last commands of this kind took. Undefined when none of them was measured. */
  peakBytesOf(kind: string): number | undefined {
    const { peaks, sharedPeaks } = this.uses.get(kind) ?? UNUSED;
    const known = peaks.length > 0 ? peaks : sharedPeaks;
    return known.length === 0 ? undefined : Math.max(...known);
  }

  cpusOf(kind: string): number | undefined {
    return this.uses.get(kind)?.cpus;
  }

  /** How many of the last commands of this kind in a row were quick. Undefined for a new kind. */
  quickRunsOf(kind: string): number | undefined {
    return this.uses.get(kind)?.quickRuns;
  }

  learn(kinds: readonly string[], { peakBytes, cpus, quick }: CommandRun): void {
    const alone = kinds.length === 1;
    for (const kind of kinds) {
      const use = this.uses.get(kind) ?? UNUSED;
      const peaksWith = (peaks: readonly number[]): readonly number[] => (peakBytes === undefined ? peaks : [...peaks, peakBytes].slice(-KEPT_PEAKS));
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
}
