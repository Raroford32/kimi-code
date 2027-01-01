import { expect, it } from 'vitest';

import { readIdleMs } from '#/_base/utils/cpuIdle';

const STAT = `cpu  40 0 40 4000 400 0 0 0 0 0
cpu0 10 0 10 1000 100 0 0 0 0 0
cpu1 10 0 10 2000 0 0 0 0 0 0
cpu10 10 0 10 500 0 0 0 0 0 0
intr 1 2 3
ctxt 10
`;

it.each([
  { cpus: [0], ms: 11_000 },
  { cpus: [0, 1], ms: 31_000 },
  { cpus: [10, 99], ms: 5000 },
  { cpus: [], ms: 0 },
])('adds up the idle time of the CPUs $cpus, with the time in which they wait for a disk', ({ cpus, ms }) => {
  expect(readIdleMs(cpus, (path) => (path === '/proc/stat' ? STAT : undefined))).toBe(ms);
});

it('is unknown where the system does not tell', () => {
  expect(readIdleMs([0], () => undefined)).toBeUndefined();
});

it.runIf(process.platform === 'linux')('reads what this system tells', () => {
  expect(readIdleMs([0, 1, 2, 3])).toBeGreaterThan(0);
});
