import { MAX_TIMER_DELAY_MS } from '#/_base/utils/timer';
import { ConfigTarget, type IConfigService } from '#/app/config/config';
import { LOOP_CONTROL_SECTION } from '#/agent/loop/configSection';

import { LEGACY_BACKGROUND_SECTION, TASK_SECTION } from './configSection';

export const PRINT_WAIT_CEILING_S_DEFAULT = Math.floor(MAX_TIMER_DELAY_MS / 1000);

export const PRINT_MAX_TURNS_DEFAULT = 100_000;

export const PRINT_BASH_TASK_TIMEOUT_S_DEFAULT = 0;

type SectionValue = Record<string, unknown>;

async function fillSectionDefault(
  config: IConfigService,
  domain: string,
  key: string,
  value: number,
  legacyUserValue?: SectionValue,
): Promise<void> {
  const section = config.inspect<SectionValue>(domain).value;
  if (section?.[key] !== undefined || legacyUserValue?.[key] !== undefined) return;
  await config.set(domain, { ...section, [key]: value }, ConfigTarget.Memory);
}

export async function applyPrintModeConfigDefaults(config: IConfigService): Promise<void> {
  await fillSectionDefault(
    config,
    TASK_SECTION,
    'bashTaskTimeoutS',
    PRINT_BASH_TASK_TIMEOUT_S_DEFAULT,
    config.inspect<SectionValue>(LEGACY_BACKGROUND_SECTION).userValue,
  );
  await fillSectionDefault(config, LOOP_CONTROL_SECTION, 'maxStepsPerTurn', 0);
}
