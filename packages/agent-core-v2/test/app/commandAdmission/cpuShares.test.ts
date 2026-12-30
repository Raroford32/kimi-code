import { describe, expect, it } from 'vitest';

import { type CpuShare, type CpuUser, placeShare, shareBeside } from '#/app/commandAdmission/cpuShares';

const using = (count: number, wantedCpus?: number, share?: CpuShare): CpuUser[] => Array.from({ length: count }, () => ({ share, wantedCpus }));

it.each([
  { cpus: 124, others: 0, share: 124 },
  { cpus: 124, others: 1, share: 124 },
  { cpus: 124, others: 3, share: 64 },
  { cpus: 124, others: 30, share: 8 },
  { cpus: 124, others: 126, share: 8 },
  { cpus: 12, others: 100, share: 8 },
  { cpus: 4, others: 0, share: 4 },
  { cpus: 4, others: 100, share: 4 },
])('is $share of $cpus CPUs beside $others others', ({ cpus, others, share }) => {
  expect(shareBeside(others, cpus)).toBe(share);
});

describe('the place of a share', () => {
  it('is everywhere when it is large enough', () => {
    expect(placeShare(124, 124, [])).toBeUndefined();
    expect(placeShare(4, 4, using(100))).toBeUndefined();
  });

  it('is spread evenly over the CPUs for 127 commands', () => {
    const running: CpuUser[] = [];
    for (let index = 0; index < 127; index += 1) running.push({ share: placeShare(124, 8, running), wantedCpus: 8 });
    const uses = Array.from({ length: 124 }, (_, cpu) => running.filter(({ share }) => cpu >= share!.start && cpu < share!.start + share!.size).length);
    expect(Math.min(...uses)).toBeGreaterThanOrEqual(5);
    expect(Math.max(...uses)).toBeLessThanOrEqual(12);
    expect(new Set(running.map(({ share }) => share!.size))).toEqual(new Set([8]));
  });

  it('avoids those that work, not those that only wait', () => {
    const [idle, busy] = [{ start: 0, size: 8 }, { start: 8, size: 116 }];
    expect(placeShare(124, 8, [...using(20, 0, idle), ...using(1, 100, busy)])).toEqual(idle);
  });
});
