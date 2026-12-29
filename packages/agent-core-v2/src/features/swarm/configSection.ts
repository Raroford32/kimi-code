import { z } from 'zod';

import {
  type ConfigDiagnostic,
  type EnvBindings,
  envBindings,
  stripEnvBoundFields,
  type IConfigService,
} from '#/app/config/config';
import { registerConfigSection } from '#/app/config/configSectionContributions';

export const SWARM_SECTION = 'swarm';

export const SwarmConfigSchema = z.object({
  timeoutMs: z.number().int().min(0).optional(),
  maxSubagents: z.number().int().min(1).optional(),
  stopGraceMs: z.number().int().min(0).optional(),
  launchIntervalMs: z.number().int().min(0).optional(),
  retryMaxDelayMs: z.number().int().min(0).optional(),
  retryBudgetMs: z.number().int().min(0).optional(),
  maxHeapPercent: z.number().int().min(0).max(100).optional(),
  minAvailableMemoryMb: z.number().int().min(0).optional(),
  maxLoopDelayMs: z.number().int().min(0).optional(),
});

export type SwarmConfig = z.infer<typeof SwarmConfigSchema>;

export const DEFAULT_SWARM_TIMEOUT_MS = 2 * 60 * 60 * 1000;

export const SWARM_TIMEOUT_ENV = 'KIMI_CODE_SWARM_TIMEOUT_MS';

export const DEFAULT_SWARM_MAX_SUBAGENTS = 1000;

export const SWARM_MAX_SUBAGENTS_ENV = 'KIMI_CODE_AGENT_SWARM_MAX_SUBAGENTS';

export const DEFAULT_SWARM_STOP_GRACE_MS = 15_000;

export const SWARM_STOP_GRACE_ENV = 'KIMI_CODE_SWARM_STOP_GRACE_MS';

export const SWARM_LAUNCH_INTERVAL_ENV = 'KIMI_CODE_SWARM_LAUNCH_INTERVAL_MS';

export const DEFAULT_SWARM_RETRY_MAX_DELAY_MS = 60_000;

export const SWARM_RETRY_MAX_DELAY_ENV = 'KIMI_CODE_SWARM_RETRY_MAX_DELAY_MS';

export const DEFAULT_SWARM_RETRY_BUDGET_MS = 0;

export const SWARM_RETRY_BUDGET_ENV = 'KIMI_CODE_SWARM_RETRY_BUDGET_MS';

export const DEFAULT_SWARM_MAX_HEAP_PERCENT = 70;

export const SWARM_MAX_HEAP_PERCENT_ENV = 'KIMI_CODE_SWARM_MAX_HEAP_PERCENT';

export const SWARM_MIN_AVAILABLE_MEMORY_ENV = 'KIMI_CODE_SWARM_MIN_AVAILABLE_MEMORY_MB';

// With 127 members at work, no single delay in a healthy server was longer than 217 ms. The limit applies to the mean over a second.
export const DEFAULT_SWARM_MAX_LOOP_DELAY_MS = 250;

export const SWARM_MAX_LOOP_DELAY_ENV = 'KIMI_CODE_SWARM_MAX_LOOP_DELAY_MS';

function parsePositiveIntegerEnv(raw: string): number | undefined {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

function parseNonNegativeIntegerEnv(raw: string): number | undefined {
  if (raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function parsePercentEnv(raw: string): number | undefined {
  const parsed = parseNonNegativeIntegerEnv(raw);
  return parsed !== undefined && parsed <= 100 ? parsed : undefined;
}

export const swarmEnvBindings: EnvBindings<SwarmConfig> = envBindings(SwarmConfigSchema, {
  timeoutMs: { env: SWARM_TIMEOUT_ENV, parse: parsePositiveIntegerEnv },
  maxSubagents: { env: SWARM_MAX_SUBAGENTS_ENV, parse: parsePositiveIntegerEnv },
  stopGraceMs: { env: SWARM_STOP_GRACE_ENV, parse: parseNonNegativeIntegerEnv },
  launchIntervalMs: { env: SWARM_LAUNCH_INTERVAL_ENV, parse: parseNonNegativeIntegerEnv },
  retryMaxDelayMs: { env: SWARM_RETRY_MAX_DELAY_ENV, parse: parseNonNegativeIntegerEnv },
  retryBudgetMs: { env: SWARM_RETRY_BUDGET_ENV, parse: parseNonNegativeIntegerEnv },
  maxHeapPercent: { env: SWARM_MAX_HEAP_PERCENT_ENV, parse: parsePercentEnv },
  minAvailableMemoryMb: { env: SWARM_MIN_AVAILABLE_MEMORY_ENV, parse: parseNonNegativeIntegerEnv },
  maxLoopDelayMs: { env: SWARM_MAX_LOOP_DELAY_ENV, parse: parseNonNegativeIntegerEnv },
});

export const stripSwarmEnv = stripEnvBoundFields(swarmEnvBindings);

const REPORTED_ENV = [
  { env: SWARM_MAX_SUBAGENTS_ENV, parse: parsePositiveIntegerEnv, accepts: 'a positive integer' },
  { env: SWARM_MAX_HEAP_PERCENT_ENV, parse: parsePercentEnv, accepts: 'an integer from 0 to 100' },
  ...[
    SWARM_STOP_GRACE_ENV,
    SWARM_LAUNCH_INTERVAL_ENV,
    SWARM_RETRY_MAX_DELAY_ENV,
    SWARM_RETRY_BUDGET_ENV,
    SWARM_MIN_AVAILABLE_MEMORY_ENV,
    SWARM_MAX_LOOP_DELAY_ENV,
  ].map((env) => ({ env, parse: parseNonNegativeIntegerEnv, accepts: 'a non-negative integer' })),
];

function collectInvalidEnv(
  _rawSection: unknown,
  getEnv: (name: string) => string | undefined,
): readonly ConfigDiagnostic[] {
  return REPORTED_ENV.flatMap(({ env, parse, accepts }): ConfigDiagnostic[] => {
    const raw = getEnv(env);
    if (raw === undefined || raw.trim() === '' || parse(raw) !== undefined) return [];
    return [{
      domain: SWARM_SECTION,
      severity: 'warning',
      message: `${env} must be ${accepts}, got ${JSON.stringify(raw)}. The value was ignored.`,
    }];
  });
}

registerConfigSection(SWARM_SECTION, SwarmConfigSchema, {
  defaultValue: {
    timeoutMs: DEFAULT_SWARM_TIMEOUT_MS,
    maxSubagents: DEFAULT_SWARM_MAX_SUBAGENTS,
    stopGraceMs: DEFAULT_SWARM_STOP_GRACE_MS,
    retryMaxDelayMs: DEFAULT_SWARM_RETRY_MAX_DELAY_MS,
    retryBudgetMs: DEFAULT_SWARM_RETRY_BUDGET_MS,
    maxHeapPercent: DEFAULT_SWARM_MAX_HEAP_PERCENT,
    maxLoopDelayMs: DEFAULT_SWARM_MAX_LOOP_DELAY_MS,
  },
  env: swarmEnvBindings,
  stripEnv: stripSwarmEnv,
  collectDiagnostics: collectInvalidEnv,
});

export function resolveSwarmTimeoutMs(config: IConfigService): number {
  return (
    config.get<SwarmConfig | undefined>(SWARM_SECTION)?.timeoutMs ?? DEFAULT_SWARM_TIMEOUT_MS
  );
}

export function resolveSwarmMaxSubagents(config: IConfigService): number {
  return (
    config.get<SwarmConfig | undefined>(SWARM_SECTION)?.maxSubagents ?? DEFAULT_SWARM_MAX_SUBAGENTS
  );
}

export interface SwarmScheduling {
  readonly launchIntervalMs: number | undefined;
  readonly retryMaxDelayMs: number;
  readonly retryBudgetMs: number;
  readonly stopGraceMs: number;
}

export function resolveSwarmScheduling(config: IConfigService): SwarmScheduling {
  const section = config.get<SwarmConfig | undefined>(SWARM_SECTION);
  return {
    launchIntervalMs: section?.launchIntervalMs,
    retryMaxDelayMs: section?.retryMaxDelayMs ?? DEFAULT_SWARM_RETRY_MAX_DELAY_MS,
    retryBudgetMs: section?.retryBudgetMs ?? DEFAULT_SWARM_RETRY_BUDGET_MS,
    stopGraceMs: section?.stopGraceMs ?? DEFAULT_SWARM_STOP_GRACE_MS,
  };
}

export interface SwarmHostLimits {
  readonly maxHeapPercent: number;
  readonly minAvailableMemoryMb: number | undefined;
  readonly maxLoopDelayMs: number;
}

export function resolveSwarmHostLimits(config: IConfigService): SwarmHostLimits {
  const section = config.get<SwarmConfig | undefined>(SWARM_SECTION);
  return {
    maxHeapPercent: section?.maxHeapPercent ?? DEFAULT_SWARM_MAX_HEAP_PERCENT,
    minAvailableMemoryMb: section?.minAvailableMemoryMb,
    maxLoopDelayMs: section?.maxLoopDelayMs ?? DEFAULT_SWARM_MAX_LOOP_DELAY_MS,
  };
}
