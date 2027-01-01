import type { SwarmCardCounts, SwarmCardRow, SwarmProgress, SwarmWaitReason } from '../../../core/client';
import type { Translator } from '../../../core/contracts';
import { formatDuration } from '../../../core/lib';
import { cleanRetryErrorMessage } from '../retryPresentation';
import { SWARM_ROW_STATUS_KEYS, swarmRowStatus } from './toolArgs';

export interface SwarmStatusTexts {
  readonly counts: string;
  readonly wait: string;
  readonly error: string;
}

const WAIT_KEYS: Record<SwarmWaitReason, string | undefined> = {
  rate_limit: 'tools.swarm.waitRateLimit',
  low_memory: 'tools.swarm.waitLowMemory',
  host_pressure: 'tools.swarm.waitHostPressure',
  concurrency_limit: 'tools.swarm.waitConcurrencyLimit',
  launch_pacing: undefined,
};

function timeUntil(at: string | undefined, now: number, locale: string): string {
  const left = at === undefined ? 0 : Date.parse(at) - now;
  return left > 0 ? formatDuration(Math.ceil(left / 1000) * 1000, locale) : '';
}

export function swarmRowStateText(t: Translator, locale: string, row: SwarmCardRow, now: number): string {
  if (row.retryAt === undefined) return t(SWARM_ROW_STATUS_KEYS[swarmRowStatus(row)]);
  const time = timeUntil(row.retryAt, now, locale);
  return time === '' ? t('tools.swarm.retryPending') : t('tools.swarm.retryIn', { time });
}

function countsText(t: Translator, counts: SwarmCardCounts, running: boolean): string {
  const { queued, suspended, completed, failed, cancelled } = counts;
  if (!running) {
    if (failed + cancelled === 0) return '';
    return t(cancelled > 0 ? 'tools.swarm.doneSubWithCancelled' : 'tools.swarm.doneSub', { completed, failed, cancelled });
  }
  const parts: readonly (readonly [string, number])[] = [
    ['tools.swarm.runningSub', counts.running],
    ['tools.swarm.queuedSub', queued],
    ['tools.swarm.suspendedSub', suspended],
    ['tools.swarm.failedSub', failed],
    ['tools.swarm.cancelledSub', cancelled],
  ];
  return parts.filter(([, count]) => count > 0).map(([key, count]) => t(key, { count })).join(' · ');
}

function waitText(t: Translator, locale: string, progress: SwarmProgress | undefined, now: number): string {
  const key = progress?.waitReason === undefined ? undefined : WAIT_KEYS[progress.waitReason];
  if (key === undefined) {
    const count = progress?.waitingForModel ?? 0;
    return count === 0 ? '' : t('tools.swarm.waitForModel', { count });
  }
  const time = progress?.waitReason === 'rate_limit' ? timeUntil(progress.nextAttemptAt, now, locale) : '';
  return time === '' ? t(key) : t('tools.swarm.waitRateLimitUntil', { time });
}

export function swarmStatusTexts(
  t: Translator,
  locale: string,
  { counts, running, progress, now }: { counts: SwarmCardCounts; running: boolean; progress: SwarmProgress | undefined; now: number },
): SwarmStatusTexts {
  const live = running ? progress : undefined;
  const lastError = counts.suspended > 0 || live?.waitReason === 'rate_limit' ? cleanRetryErrorMessage(live?.lastError) : '';
  return {
    counts: countsText(t, counts, running),
    wait: waitText(t, locale, live, now),
    error: lastError === '' ? '' : t('tools.swarm.lastError', { message: lastError }),
  };
}
