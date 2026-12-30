import { execFileSync } from 'node:child_process';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { until } from '@moonshot-ai/testkit/fixtures';
import { expect, it } from 'vitest';

import { watchEventLoopFreezes, type EventLoopFreeze } from '#/_base/utils/eventLoopFreezes';

/** Runs for this long, however little of the CPU it gets. */
const spin = (ms: number): void => {
  const start = process.cpuUsage();
  while ((process.cpuUsage(start).user + process.cpuUsage(start).system) / 1000 < ms);
};

const collectGarbage = (): void => {
  setFlagsFromString('--expose-gc');
  const collect = runInNewContext('gc') as () => void;
  const end = performance.now() + 600;
  while (performance.now() < end) collect();
};

it.each<{ readonly what: string; readonly freeze: () => void; readonly part: keyof EventLoopFreeze }>([
  { what: 'its own work', freeze: () => spin(600), part: 'workMs' },
  { what: 'a call that waits for something else', freeze: () => execFileSync(process.execPath, ['-e', 'setTimeout(() => {}, 600)']), part: process.platform === 'linux' ? 'blockedMs' : 'workMs' },
  { what: 'garbage collections', freeze: collectGarbage, part: 'garbageCollectionMs' },
])('tells that a freeze came from $what', async ({ freeze, part }) => {
  const freezes: EventLoopFreeze[] = [];
  const watch = watchEventLoopFreezes(400, (seen) => freezes.push(seen));
  try {
    freeze();
    const [seen] = await until('the freeze to be reported', () => (freezes.length > 0 ? freezes : undefined));
    expect(seen!.ms).toBeGreaterThanOrEqual(400);
    expect(seen![part]).toBeGreaterThan(400);
  } finally {
    watch.dispose();
  }
});
