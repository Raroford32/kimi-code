import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';

import { TIMEOUTS } from '@moonshot-ai/testkit/fixtures';
import { expect, it } from 'vitest';

import { readMainThreadTime } from '#/_base/utils/cpuWait';

it.runIf(process.platform === 'linux')('counts how long this process ran, and how long others kept it from running', async () => {
  const others = Array.from({ length: 4 * availableParallelism() }, () => spawn('/bin/sh', ['-c', 'while :; do :; done'], { stdio: 'ignore' }));
  const before = readMainThreadTime()!;
  const waitedWhileBusy = (): number => {
    const end = performance.now() + 20;
    while (performance.now() < end);
    return readMainThreadTime()!.waitedMs - before.waitedMs;
  };
  try {
    await expect.poll(waitedWhileBusy, { timeout: TIMEOUTS.wait }).toBeGreaterThan(100);
    expect(readMainThreadTime()!.ranMs).toBeGreaterThan(before.ranMs);
  } finally {
    for (const other of others) other.kill('SIGKILL');
  }
});

it.runIf(process.platform !== 'linux')('is unknown on other systems', () => {
  expect(readMainThreadTime()).toBeUndefined();
});
