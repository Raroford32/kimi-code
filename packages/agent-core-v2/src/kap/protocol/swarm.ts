import { z } from 'zod';

import { isoDateTimeSchema } from './primitives';

export const SWARM_PROGRESS_FIELD = 'swarm.progress';

export const swarmWaitReasonSchema = z.enum([
  'rate_limit',
  'low_memory',
  'host_pressure',
  'concurrency_limit',
  'launch_pacing',
]);
export type SwarmWaitReasonWire = z.infer<typeof swarmWaitReasonSchema>;

const memberCountSchema = z.number().int().nonnegative();

export const swarmProgressSchema = z.object({
  total: memberCountSchema,
  queued: memberCountSchema,
  running: memberCountSchema,
  suspended: memberCountSchema,
  completed: memberCountSchema,
  failed: memberCountSchema,
  aborted: memberCountSchema,
  waiting_for_model: memberCountSchema.optional(),
  next_attempt_at: isoDateTimeSchema.optional(),
  wait_reason: swarmWaitReasonSchema.optional(),
  last_error: z.string().optional(),
});
export type SwarmProgressWire = z.infer<typeof swarmProgressSchema>;
