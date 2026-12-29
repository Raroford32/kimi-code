const KEPT_PEAKS = 8;
const KEPT_KINDS = 1000;

/** How much memory earlier commands of each kind took at their peak. */
export class CommandUses {
  private readonly peaks = new Map<string, readonly number[]>();

  /** The most that one of the last commands of this kind took. Undefined for a new kind. */
  of(kind: string): number | undefined {
    const peaks = this.peaks.get(kind);
    return peaks === undefined ? undefined : Math.max(...peaks);
  }

  learn(kinds: readonly string[], peakBytes: number): void {
    for (const kind of kinds) {
      const peaks = this.peaks.get(kind) ?? [];
      this.peaks.delete(kind);
      this.peaks.set(kind, [...peaks, peakBytes].slice(-KEPT_PEAKS));
    }
    for (const oldest of this.peaks.keys()) {
      if (this.peaks.size <= KEPT_KINDS) return;
      this.peaks.delete(oldest);
    }
  }
}
