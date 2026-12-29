import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';

import { until } from '@moonshot-ai/testkit/fixtures';
import { expect, it } from 'vitest';

import { readCpuWaitMs } from '#/_base/utils/cpuWait';

it.runIf(process.platform === 'linux')('grows while other processes keep this one from running', async () => {
  const others = Array.from({ length: 4 * availableParallelism() }, () => spawn('/bin/sh', ['-c', 'while :; do :; done'], { stdio: 'ignore' }));
  try {
    const before = readCpuWaitMs()!;
    await until('this process to wait for a CPU', () => {
      const end = performance.now() + 20;
      while (performance.now() < end);
      return readCpuWaitMs()! > before + 100;
    });
  } finally {
    for (const other of others) other.kill('SIGKILL');
  }
});

it.runIf(process.platform !== 'linux')('is unknown on other systems', () => {
  expect(readCpuWaitMs()).toBeUndefined();
});
