const KEPT_PEAKS = 8;
const KEPT_KINDS = 1000;

/** How much memory earlier commands took at their peak. */
export class CommandUses {
  private readonly peaks = new Map<string, readonly number[]>();

  /** The most that commands of these kinds took lately, or undefined if one of the kinds is new. */
  ofKinds(kinds: readonly string[]): number | undefined {
    return this.most(kinds);
  }

  /** The same, but a new kind counts like others of its program. Undefined if the program is new too. */
  ofPrograms(kinds: readonly string[]): number | undefined {
    return this.most(kinds.map((kind) => (this.peaks.has(kind) ? kind : programOf(kind))));
  }

  learn(kinds: readonly string[], peakBytes: number): void {
    for (const key of new Set(kinds.flatMap((kind) => [kind, programOf(kind)]))) {
      const peaks = this.peaks.get(key) ?? [];
      this.peaks.delete(key);
      this.peaks.set(key, [...peaks, peakBytes].slice(-KEPT_PEAKS));
    }
    for (const oldest of this.peaks.keys()) {
      if (this.peaks.size <= KEPT_KINDS) return;
      this.peaks.delete(oldest);
    }
  }

  private most(keys: readonly string[]): number | undefined {
    let most = 0;
    for (const key of keys) {
      const peaks = this.peaks.get(key);
      if (peaks === undefined) return undefined;
      most = Math.max(most, ...peaks);
    }
    return most;
  }
}

function programOf(kind: string): string {
  return `${kind.split(' ', 1)[0]!} *`;
}
