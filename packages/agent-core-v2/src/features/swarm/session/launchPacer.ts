// After the provider has refused a subagent, each answer to one that started since then halves the wait, and the third answer ends it.
const INTERVALS_AFTER_REFUSAL_MS: readonly number[] = [3000, 1500, 750];

/** How long a swarm waits between two starts: as long as the user wants, and longer after the provider has refused a subagent. */
export class LaunchPacer {
  private pace = 0;
  private answersSinceRefusal = INTERVALS_AFTER_REFUSAL_MS.length;
  private lastLaunchAt = Number.NEGATIVE_INFINITY;
  private notBefore = Number.NEGATIVE_INFINITY;

  constructor(private readonly configuredIntervalMs = 0) {}

  get slowedDown(): boolean {
    return this.intervalMs > this.configuredIntervalMs || this.notBefore > this.lastLaunchAt;
  }

  get nextLaunchAt(): number {
    return Math.max(this.notBefore, this.lastLaunchAt + this.intervalMs);
  }

  launched(now: number): number {
    this.lastLaunchAt = now;
    return this.pace;
  }

  // Only a member launched at the current pace says anything about it.
  answered(pace: number): void {
    if (pace !== this.pace) return;
    this.pace += 1;
    this.answersSinceRefusal += 1;
  }

  refused(now: number, retryAfterMs: number | undefined): void {
    this.pace += 1;
    this.answersSinceRefusal = 0;
    this.notBefore = Math.max(this.notBefore, now + (retryAfterMs ?? this.intervalMs));
  }

  skipInterval(): void {
    this.lastLaunchAt = Number.NEGATIVE_INFINITY;
  }

  private get intervalMs(): number {
    return Math.max(this.configuredIntervalMs, INTERVALS_AFTER_REFUSAL_MS[this.answersSinceRefusal] ?? 0);
  }
}
