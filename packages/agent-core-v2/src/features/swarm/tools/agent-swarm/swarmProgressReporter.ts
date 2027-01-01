import type { SwarmProgress } from '#/features/swarm/session/swarmProgress';
import { SWARM_PROGRESS_FIELD, type SwarmProgressWire } from '#/kap/protocol/swarm';

const REPORT_INTERVAL_MS = 250;

export class SwarmProgressReporter {
  private pending: SwarmProgress | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly setFields: (fields: { readonly [SWARM_PROGRESS_FIELD]: SwarmProgressWire }) => void) {}

  report(progress: SwarmProgress): void {
    this.pending = progress;
    if (this.timer === undefined) this.publishAndWait();
  }

  finish(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.publish();
  }

  private publishAndWait(): void {
    if (this.pending === undefined) return;
    this.publish();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.publishAndWait();
    }, REPORT_INTERVAL_MS);
  }

  private publish(): void {
    if (this.pending === undefined) return;
    const progress = toWire(this.pending);
    this.pending = undefined;
    this.setFields({ [SWARM_PROGRESS_FIELD]: progress });
  }
}

function toWire(progress: SwarmProgress): SwarmProgressWire {
  const { total, queued, running, waitingForModel, suspended, completed, failed, aborted, nextAttemptAt, waitReason, lastError } = progress;
  return {
    total,
    queued,
    running,
    suspended,
    completed,
    failed,
    aborted,
    ...(waitingForModel === 0 ? {} : { waiting_for_model: waitingForModel }),
    ...(nextAttemptAt === undefined ? {} : { next_attempt_at: new Date(nextAttemptAt).toISOString() }),
    ...(waitReason === undefined ? {} : { wait_reason: waitReason }),
    ...(lastError === undefined ? {} : { last_error: lastError }),
  };
}
