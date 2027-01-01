import { expect, it } from 'vitest';

import { LaunchPacer } from '#/features/swarm/session/launchPacer';

/** When the next subagents start, if each of them gets an answer at once. */
function launchesAfter(pacer: LaunchPacer, now: number, count: number): number[] {
  return Array.from({ length: count }, () => {
    const at = Math.max(now, pacer.nextLaunchAt);
    pacer.answered(pacer.launched(at));
    return at;
  });
}

it.each([
  { interval: undefined, launches: [0, 0, 0, 0] },
  { interval: 0, launches: [0, 0, 0, 0] },
  { interval: 700, launches: [0, 700, 1400, 2100] },
])('makes no subagent wait unless the user wants it, here with an interval of $interval ms', ({ interval, launches }) => {
  const pacer = new LaunchPacer(interval);
  expect(launchesAfter(pacer, 0, 4)).toEqual(launches);
  expect(pacer.slowedDown).toBe(false);
});

it.each([
  { interval: undefined, launches: [3000, 4500, 5250, 5250, 5250] },
  { interval: 700, launches: [3000, 4500, 5250, 5950, 6650] },
  { interval: 5000, launches: [5000, 10_000, 15_000, 20_000, 25_000] },
])('slows down after a refusal until three subagents got an answer, here with an interval of $interval ms', ({ interval, launches }) => {
  const pacer = new LaunchPacer(interval);
  pacer.refused(0, undefined);
  expect(pacer.slowedDown).toBe(true);
  expect(launchesAfter(pacer, 0, 5)).toEqual(launches);
  expect(pacer.slowedDown).toBe(false);
});

it('learns nothing from the answer to a subagent that started before the refusal', () => {
  const pacer = new LaunchPacer(undefined);
  const before = pacer.launched(0);
  pacer.refused(0, undefined);
  for (let count = 0; count < 3; count += 1) pacer.answered(before);
  expect(launchesAfter(pacer, 0, 2)).toEqual([3000, 4500]);
});
