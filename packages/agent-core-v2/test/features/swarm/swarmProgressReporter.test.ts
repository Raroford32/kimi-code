import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { SwarmProgress } from '#/features/swarm/session/swarmProgress';
import { SwarmProgressReporter } from '#/features/swarm/tools/agent-swarm/swarmProgressReporter';
import { SWARM_PROGRESS_FIELD, swarmProgressSchema, type SwarmProgressWire } from '#/kap/protocol/swarm';

const TOTAL = 1000;
const progressAt = (completed: number, extra: Partial<SwarmProgress> = {}): SwarmProgress => ({
  total: TOTAL, queued: 0, running: TOTAL - completed, waitingForModel: 0, suspended: 0, completed, failed: 0, aborted: 0, ...extra,
});

let published: SwarmProgressWire[];
let reporter: SwarmProgressReporter;

beforeEach(() => {
  vi.useFakeTimers();
  published = [];
  reporter = new SwarmProgressReporter((fields) => { published.push(fields[SWARM_PROGRESS_FIELD]); });
});

afterEach(() => {
  vi.useRealTimers();
});

it('sends the first state at once, about four a second after that, and always the last one', () => {
  reporter.report(progressAt(0));
  expect(published).toHaveLength(1);
  for (let completed = 1; completed <= TOTAL; completed += 1) {
    vi.advanceTimersByTime(2);
    reporter.report(progressAt(completed));
  }
  expect(published.length).toBeLessThanOrEqual(1 + (TOTAL + 1) * 2 / 250 + 1);
  expect(published.length).toBeGreaterThan(5);
  reporter.finish();
  expect(published.at(-1)!.completed).toBe(TOTAL);
  expect(vi.getTimerCount()).toBe(0);
});

it('sends a state that is followed by silence, and nothing while nothing changes', () => {
  reporter.report(progressAt(0));
  reporter.report(progressAt(1));
  vi.advanceTimersByTime(60_000);
  expect(published.map(({ completed }) => completed)).toEqual([0, 1]);
  expect(vi.getTimerCount()).toBe(0);
  reporter.finish();
  expect(published).toHaveLength(2);
});

it('writes the waiting details as the protocol names them, and leaves out what does not apply', () => {
  reporter.report(progressAt(3, { running: 0, suspended: TOTAL - 3, nextAttemptAt: 1_800_000_000_000, waitReason: 'rate_limit', lastError: 'Slow down.' }));
  reporter.report(progressAt(4, { waitingForModel: 90 }));
  reporter.finish();
  reporter.report(progressAt(5));
  expect(published).toEqual([
    {
      total: TOTAL, queued: 0, running: 0, suspended: TOTAL - 3, completed: 3, failed: 0, aborted: 0,
      next_attempt_at: '2027-01-15T08:00:00.000Z', wait_reason: 'rate_limit', last_error: 'Slow down.',
    },
    { total: TOTAL, queued: 0, running: TOTAL - 4, waiting_for_model: 90, suspended: 0, completed: 4, failed: 0, aborted: 0 },
    { total: TOTAL, queued: 0, running: TOTAL - 5, suspended: 0, completed: 5, failed: 0, aborted: 0 },
  ]);
  for (const progress of published) expect(swarmProgressSchema.strict().parse(progress)).toEqual(progress);
});
