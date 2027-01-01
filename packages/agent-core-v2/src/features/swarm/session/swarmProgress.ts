export type SwarmWaitReason = 'rate_limit' | 'low_memory' | 'host_pressure' | 'concurrency_limit' | 'launch_pacing';

export interface SwarmProgress {
  readonly total: number;
  readonly queued: number;
  readonly running: number;
  /** How many of the running ones wait until the provider takes their request. */
  readonly waitingForModel: number;
  readonly suspended: number;
  readonly completed: number;
  readonly failed: number;
  readonly aborted: number;
  readonly nextAttemptAt?: number;
  readonly waitReason?: SwarmWaitReason;
  readonly lastError?: string;
}
