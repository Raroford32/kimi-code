const INITIAL_INTERVAL_MS = 700;
const RATE_LIMIT_INTERVAL_MS = 3000;
// The server's load is read once a second, so a pace has to hold for that long to prove itself.
const SHORTEST_PROOF_MS = 1000;
const FORGETS_IN_MS = 30_000;

export class LaunchPacer {
  private readonly baseIntervalMs: number;
  private readonly shortestIntervalMs: number;
  private intervalMs: number;
  private pace = 0;
  private paceProvenAt = Number.NEGATIVE_INFINITY;
  private proofMs = 0;
  private slowedByLoadAt = Number.NEGATIVE_INFINITY;
  private slowedByRefusal = false;
  private lastLaunchAt = Number.NEGATIVE_INFINITY;
  private notBefore = Number.NEGATIVE_INFINITY;

  constructor(private readonly fixedIntervalMs: number | undefined) {
    this.baseIntervalMs = fixedIntervalMs ?? INITIAL_INTERVAL_MS;
    this.shortestIntervalMs = fixedIntervalMs ?? 0;
    this.intervalMs = this.baseIntervalMs;
  }

  get slowedDown(): boolean {
    return this.intervalMs > this.baseIntervalMs || this.notBefore > this.lastLaunchAt;
  }

  launched(now: number): number {
    this.lastLaunchAt = now;
    return this.pace;
  }

  // The server has started a member. That says nothing about a provider that has refused others.
  startedUp(now: number, pace: number): void {
    if (!this.slowedByRefusal) this.speedUp(now, pace);
  }

  answered(now: number, pace: number): void {
    if (this.slowedByRefusal) this.speedUp(now, pace);
  }

  refused(now: number, retryAfterMs: number | undefined): void {
    this.pace += 1;
    this.slowedByRefusal = true;
    this.intervalMs = Math.max(this.intervalMs, RATE_LIMIT_INTERVAL_MS);
    this.notBefore = Math.max(this.notBefore, now + (retryAfterMs ?? this.intervalMs));
  }

  skipInterval(): void {
    this.lastLaunchAt = Number.NEGATIVE_INFINITY;
  }

  // The more often the server gets slow, the longer each pace has to hold before it rises.
  startOver(now: number): void {
    this.pace += 1;
    this.proofMs = Math.max(SHORTEST_PROOF_MS, this.proofMs * 2 ** (1 - (now - this.slowedByLoadAt) / FORGETS_IN_MS));
    this.slowedByLoadAt = now;
    this.intervalMs = Math.max(this.intervalMs, this.baseIntervalMs);
  }

  // Starting a member is work for the server's one main thread, and starting many at once takes longer than starting them in turn.
  nextLaunchAt(startingUp: boolean): number {
    const at = Math.max(this.notBefore, this.lastLaunchAt + this.intervalMs);
    if (!startingUp || this.fixedIntervalMs !== undefined) return at;
    return Math.max(at, this.lastLaunchAt + INITIAL_INTERVAL_MS);
  }

  // Only a member launched at the current pace says anything about it.
  private speedUp(now: number, pace: number): void {
    if (pace !== this.pace || now < this.paceProvenAt) return;
    this.pace += 1;
    this.intervalMs = Math.max(Math.floor(this.intervalMs / 2), this.shortestIntervalMs);
    this.paceProvenAt = now + this.proofMs;
    if (this.intervalMs <= this.baseIntervalMs) this.slowedByRefusal = false;
  }
}
