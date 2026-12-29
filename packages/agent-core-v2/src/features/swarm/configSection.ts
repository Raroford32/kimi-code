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
});

export type SwarmConfig = z.infer<typeof SwarmConfigSchema>;

export const DEFAULT_SWARM_TIMEOUT_MS = 2 * 60 * 60 * 1000;

export const SWARM_TIMEOUT_ENV = 'KIMI_CODE_SWARM_TIMEOUT_MS';

export const DEFAULT_SWARM_MAX_SUBAGENTS = 1000;

export const SWARM_MAX_SUBAGENTS_ENV = 'KIMI_CODE_AGENT_SWARM_MAX_SUBAGENTS';

export const DEFAULT_SWARM_STOP_GRACE_MS = 15_000;

export const SWARM_STOP_GRACE_ENV = 'KIMI_CODE_SWARM_STOP_GRACE_MS';

function parsePositiveIntegerEnv(raw: string): number | undefined {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

function parseNonNegativeIntegerEnv(raw: string): number | undefined {
  if (raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export const swarmEnvBindings: EnvBindings<SwarmConfig> = envBindings(SwarmConfigSchema, {
  timeoutMs: { env: SWARM_TIMEOUT_ENV, parse: parsePositiveIntegerEnv },
  maxSubagents: { env: SWARM_MAX_SUBAGENTS_ENV, parse: parsePositiveIntegerEnv },
  stopGraceMs: { env: SWARM_STOP_GRACE_ENV, parse: parseNonNegativeIntegerEnv },
});

export const stripSwarmEnv = stripEnvBoundFields(swarmEnvBindings);

const REPORTED_ENV = [
  { env: SWARM_MAX_SUBAGENTS_ENV, parse: parsePositiveIntegerEnv, accepts: 'a positive integer' },
  { env: SWARM_STOP_GRACE_ENV, parse: parseNonNegativeIntegerEnv, accepts: 'a non-negative integer' },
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

export function resolveSwarmStopGraceMs(config: IConfigService): number {
  return (
    config.get<SwarmConfig | undefined>(SWARM_SECTION)?.stopGraceMs ?? DEFAULT_SWARM_STOP_GRACE_MS
  );
}
