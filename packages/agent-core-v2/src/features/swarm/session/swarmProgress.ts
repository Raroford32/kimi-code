export type SwarmWaitReason = 'rate_limit' | 'host_pressure' | 'concurrency_limit' | 'launch_pacing';

export interface SwarmProgress {
  readonly total: number;
  readonly queued: number;
  readonly running: number;
  readonly suspended: number;
  readonly completed: number;
  readonly failed: number;
  readonly aborted: number;
  readonly nextAttemptAt?: number;
  readonly waitReason?: SwarmWaitReason;
  readonly lastError?: string;
}
