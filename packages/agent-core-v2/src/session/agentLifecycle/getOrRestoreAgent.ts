import type { IAgentScopeHandle, ISessionScopeHandle } from '#/_base/di/scope';
import { ISessionSubagentScopeCacheService } from '#/features/subagent/session/subagentScopeCache';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';

import { IAgentLifecycleService } from './agentLifecycle';
import { createAgentAwaitingClose } from './createAwaitingClose';

export async function getOrRestoreAgent(
  session: ISessionScopeHandle,
  agentId: string,
): Promise<IAgentScopeHandle | undefined> {
  const lifecycle = session.accessor.get(IAgentLifecycleService);
  const scopeCache = session.accessor.get(ISessionSubagentScopeCacheService);
  const live = lifecycle.handleOf(agentId);
  if (live !== undefined) {
    scopeCache.lookedUp(agentId);
    return live;
  }
  const meta = (await session.accessor.get(ISessionMetadata).read()).agents?.[agentId];
  if (meta === undefined) return undefined;
  await createAgentAwaitingClose(lifecycle, {
    agentId,
    forkedFrom: meta.forkedFrom,
    labels: meta.labels,
  });
  scopeCache.restored(agentId);
  return lifecycle.handleOf(agentId);
}
