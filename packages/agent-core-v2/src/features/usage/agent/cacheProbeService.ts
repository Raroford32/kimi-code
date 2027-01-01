import { Service } from '#/_base/di/service';
import { Event } from '#/_base/event';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import type { PromptCacheProbeEvent } from '#/app/telemetry/events';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { ISessionUsageService } from '#/features/usage/session/sessionUsage';

import { cacheProbeUsage, IAgentCacheProbeService } from './cacheProbe';
import { type UsageRecordedContext } from './usage';
import { IProviderCatalogService } from '#/features/providerCatalog/catalog/providerCatalogService';

type ProbeReason = Pick<PromptCacheProbeEvent, 'source' | 'gap_ms'>;

export class AgentCacheProbeService extends Service implements IAgentCacheProbeService {
  declare readonly _serviceBrand: undefined;

  private readonly loadedAt = Date.now();

  constructor(
    @ISessionUsageService usage: ISessionUsageService,
    @IAgentScopeContext private readonly scopeContext: IAgentScopeContext,
    @ITelemetryService private readonly telemetry: ITelemetryService,
    @IProviderCatalogService private readonly models: IProviderCatalogService,
  ) {
    super();
    const onDidRecordOwn = Event.filter(usage.onDidRecord, ({ agent }) => agent.agentId === scopeContext.agentId);
    // Every agent of the session is told of each record of all the others. With thousands of them, that adds up unless each one leaves after its first record.
    this._register(Event.once(onDidRecordOwn)((e) => this.probeFirstRecord(e)));
  }

  private probeFirstRecord(e: UsageRecordedContext): void {
    if (e.source?.type !== 'turn') return;
    if (!e.firstRecord) {
      this.probe(e, e.source.turnId, { source: 'resume', gap_ms: this.gapSinceLoadedRecord(e) });
      return;
    }
    if (this.scopeContext.forkedFrom !== undefined) this.probe(e, e.source.turnId, { source: 'fork' });
  }

  private gapSinceLoadedRecord(e: UsageRecordedContext): number | undefined {
    const previous = e.previousRecordedAt;
    if (previous === undefined || e.requestStartedAt === undefined || previous >= this.loadedAt) return undefined;
    return e.requestStartedAt - previous;
  }

  private probe(e: UsageRecordedContext, turnId: number, reason: ProbeReason): void {
    let providerType: string | undefined;
    let protocol: string | undefined;
    try {
      const model = this.models.get(e.model);
      providerType = model.providerType ?? model.protocol;
      protocol = model.protocol;
    } catch { }
    const properties: PromptCacheProbeEvent = {
      ...reason,
      turn_id: turnId,
      provider_type: providerType,
      protocol,
      ...cacheProbeUsage(e.usageReported ? e.usage : undefined),
    };
    this.telemetry.track2('prompt_cache_probe', properties);
  }
}
