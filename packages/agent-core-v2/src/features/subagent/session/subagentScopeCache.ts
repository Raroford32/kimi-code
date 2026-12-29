import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { IDisposable } from '#/_base/di/lifecycle';
import { Error2, ErrorCodes } from '#/errors';

export const SUBAGENT_SCOPE_CACHE_SIZE_ENV = 'KIMI_CODE_SUBAGENT_SCOPE_CACHE_SIZE';

export const SUBAGENT_SCOPE_EVICT_TIMEOUT_ENV = 'KIMI_CODE_SUBAGENT_SCOPE_EVICT_TIMEOUT_MS';

export const DEFAULT_SUBAGENT_SCOPE_EVICT_TIMEOUT_MS = 15_000;

/** How many idle subagent scopes each session keeps, 0 to keep all of them, undefined to let the available heap decide. */
export function resolveSubagentScopeCacheSize(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number | undefined {
  const raw = env[SUBAGENT_SCOPE_CACHE_SIZE_ENV];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    throw new Error2(
      ErrorCodes.VALIDATION_FAILED,
      `${SUBAGENT_SCOPE_CACHE_SIZE_ENV} must be an integer, got ${JSON.stringify(raw)}.`,
      { details: { value: raw } },
    );
  }
  return Math.max(0, value);
}

export function resolveSubagentScopeEvictTimeoutMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const raw = env[SUBAGENT_SCOPE_EVICT_TIMEOUT_ENV];
  if (raw === undefined || raw.trim() === '') return DEFAULT_SUBAGENT_SCOPE_EVICT_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error2(
      ErrorCodes.VALIDATION_FAILED,
      `${SUBAGENT_SCOPE_EVICT_TIMEOUT_ENV} must be a positive integer, got ${JSON.stringify(raw)}.`,
      { details: { value: raw } },
    );
  }
  return value;
}

export interface ISessionSubagentScopeCacheService {
  readonly _serviceBrand: undefined;

  /** Keeps an agent loaded until the hold is disposed. The hold may be older than the agent's scope. */
  hold(agentId: string): IDisposable;

  /** A request looked up a loaded agent and is about to use it. */
  lookedUp(agentId: string): void;

  /** A request loaded an agent that nothing is running in. */
  restored(agentId: string): void;
}

export const ISessionSubagentScopeCacheService: ServiceIdentifier<ISessionSubagentScopeCacheService> =
  createDecorator<ISessionSubagentScopeCacheService>('sessionSubagentScopeCacheService');
