import type { SwarmProgressWire } from '@moonshot-ai/kap-server/contract';

export type SwarmWaitReason = NonNullable<SwarmProgressWire['wait_reason']>;

export interface SwarmProgress {
  readonly total: number;
  readonly queued: number;
  readonly running: number;
  readonly suspended: number;
  readonly completed: number;
  readonly failed: number;
  readonly aborted: number;
  readonly waitingForModel?: number;
  readonly nextAttemptAt?: string;
  readonly waitReason?: SwarmWaitReason;
  readonly lastError?: string;
}

const PROGRESS_FIELD = 'swarm.progress';
const COUNTS = ['total', 'queued', 'running', 'suspended', 'completed', 'failed', 'aborted'] as const satisfies readonly (keyof SwarmProgressWire)[];

function isSwarmProgress(value: unknown): value is SwarmProgressWire {
  if (typeof value !== 'object' || value === null) return false;
  const progress = value as Record<string, unknown>;
  return COUNTS.every((key) => typeof progress[key] === 'number');
}

export function swarmProgressOf(fields: Readonly<Record<string, unknown>> | undefined): SwarmProgress | undefined {
  const progress = fields?.[PROGRESS_FIELD];
  if (!isSwarmProgress(progress)) return undefined;
  const { waiting_for_model: waitingForModel, next_attempt_at: nextAttemptAt, wait_reason: waitReason, last_error: lastError, ...counts } = progress;
  return { ...counts, waitingForModel, nextAttemptAt, waitReason, lastError };
}
