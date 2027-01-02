import type { LlmAdmission } from '@moonshot-ai/core/llm/policy/admission';

import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import { ILogService } from '#/_base/log/log';
import { parseBooleanEnv } from '#/_base/utils/env';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IConfigService } from '#/app/config/config';
import { resolveSwarmScheduling } from '#/features/swarm/configSection';

import { RequestAdmission, type RequestLine } from './requestAdmission';

const MODEL_REQUEST_QUEUE_ENV = 'KIMI_CODE_MODEL_REQUEST_QUEUE';
const LOG_INTERVAL_MS = 60_000;

export interface IRequestAdmissionService {
  readonly _serviceBrand: undefined;

  /** What all agents of this process share when they send requests to a provider. Undefined when the user turned it off. */
  of(providerName: string): LlmAdmission | undefined;
}

export const IRequestAdmissionService: ServiceIdentifier<IRequestAdmissionService> =
  createDecorator<IRequestAdmissionService>('requestAdmissionService');

export class RequestAdmissionService implements IRequestAdmissionService {
  declare readonly _serviceBrand: undefined;

  private readonly admissions = new Map<string, RequestAdmission>();
  private readonly enabled: boolean;

  constructor(
    @IBootstrapService bootstrap: IBootstrapService,
    @ILogService private readonly log: ILogService,
    @IConfigService private readonly config: IConfigService,
  ) {
    this.enabled = parseBooleanEnv(bootstrap.getEnv(MODEL_REQUEST_QUEUE_ENV)) !== false;
  }

  of(providerName: string): LlmAdmission | undefined {
    if (!this.enabled) return undefined;
    let admission = this.admissions.get(providerName);
    if (admission === undefined) {
      admission = new RequestAdmission(this.logWaits(providerName), () => resolveSwarmScheduling(this.config).retryBudgetMs || undefined);
      this.admissions.set(providerName, admission);
    }
    return admission;
  }

  private logWaits(provider: string): (line: RequestLine) => void {
    let loggedAt = Number.NEGATIVE_INFINITY;
    return (line) => {
      const now = performance.now();
      if (now - loggedAt < LOG_INTERVAL_MS) return;
      loggedAt = now;
      this.log.info('model requests wait because the provider takes no more at once', { provider, ...line });
    };
  }
}
