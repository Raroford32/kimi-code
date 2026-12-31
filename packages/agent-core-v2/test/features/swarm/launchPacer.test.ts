import { expect, it } from 'vitest';

import { LaunchPacer } from '#/features/swarm/session/launchPacer';

/** Launches members as fast as the pacer lets it, each of which starts up at once. */
function launchesIn(pacer: LaunchPacer, from: number, ms: number): number {
  let launches = 0;
  for (let at = from; at < from + ms; at = Math.max(at + 1, pacer.nextLaunchAt(false))) {
    pacer.startedUp(at, pacer.launched(at));
    launches += 1;
  }
  return launches;
}

it.each([
  { every: 5_000, launches: [20, 12, 9, 9, 8] },
  { every: 60_000, launches: [20, 20, 20, 20, 20] },
])('starts fewer members the more often the server gets slow, here every $every ms', ({ every, launches }) => {
  const pacer = new LaunchPacer(undefined);
  expect(launches.map((_, moment) => {
    pacer.startOver(moment * every);
    return launchesIn(pacer, moment * every, 3000);
  })).toEqual(launches);
});
