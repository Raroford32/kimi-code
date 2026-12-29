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
});

export type SwarmConfig = z.infer<typeof SwarmConfigSchema>;

export const DEFAULT_SWARM_TIMEOUT_MS = 2 * 60 * 60 * 1000;

export const SWARM_TIMEOUT_ENV = 'KIMI_CODE_SWARM_TIMEOUT_MS';

export const DEFAULT_SWARM_MAX_SUBAGENTS = 1000;

export const SWARM_MAX_SUBAGENTS_ENV = 'KIMI_CODE_AGENT_SWARM_MAX_SUBAGENTS';

function parsePositiveIntegerEnv(raw: string): number | undefined {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

export const swarmEnvBindings: EnvBindings<SwarmConfig> = envBindings(SwarmConfigSchema, {
  timeoutMs: { env: SWARM_TIMEOUT_ENV, parse: parsePositiveIntegerEnv },
  maxSubagents: { env: SWARM_MAX_SUBAGENTS_ENV, parse: parsePositiveIntegerEnv },
});

export const stripSwarmEnv = stripEnvBoundFields(swarmEnvBindings);

function collectInvalidMaxSubagentsEnv(
  _rawSection: unknown,
  getEnv: (name: string) => string | undefined,
): readonly ConfigDiagnostic[] {
  const raw = getEnv(SWARM_MAX_SUBAGENTS_ENV);
  if (raw === undefined || raw.trim() === '' || parsePositiveIntegerEnv(raw) !== undefined) return [];
  return [{
    domain: SWARM_SECTION,
    severity: 'warning',
    message: `${SWARM_MAX_SUBAGENTS_ENV} must be a positive integer, got ${JSON.stringify(raw)}. The value was ignored.`,
  }];
}

registerConfigSection(SWARM_SECTION, SwarmConfigSchema, {
  defaultValue: { timeoutMs: DEFAULT_SWARM_TIMEOUT_MS, maxSubagents: DEFAULT_SWARM_MAX_SUBAGENTS },
  env: swarmEnvBindings,
  stripEnv: stripSwarmEnv,
  collectDiagnostics: collectInvalidMaxSubagentsEnv,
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
