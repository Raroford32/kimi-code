import { describe, expect, it } from 'vitest';

import { type CpuUser, placeShare, shareOfNext } from '#/app/commandAdmission/cpuShares';

const cpus = Array.from({ length: 124 }, (_, index) => index);
const using = (count: number, wantedCpus?: number, share?: readonly number[]): CpuUser[] => Array.from({ length: count }, () => ({ cpus: share, wantedCpus }));

describe('the share of the next command on 124 CPUs', () => {
  it.each([
    { running: using(0), share: 124, why: 'alone' },
    { running: using(1), share: 124, why: 'beside one other' },
    { running: using(3), share: 64, why: 'as the fourth' },
    { running: using(30, 5), share: 8, why: 'beside 30 busy ones' },
    { running: using(126), share: 8, why: 'beside 126 that nobody has looked at' },
    { running: using(126, 0.05), share: 124, why: 'beside 126 that only wait for something' },
  ])('is $share $why', ({ running, share }) => {
    expect(shareOfNext(124, running)).toBe(share);
  });

  it('is never more than there are, however few', () => {
    expect([shareOfNext(4, using(0)), shareOfNext(4, using(100)), shareOfNext(12, using(100))]).toEqual([4, 4, 8]);
  });
});

describe('the place of a share', () => {
  it('is everywhere when it is large enough', () => {
    expect(placeShare(cpus, 124, [])).toBeUndefined();
    expect(placeShare(cpus.slice(0, 4), 4, using(100))).toBeUndefined();
  });

  it('spreads 127 commands evenly, and each of them over neighbours', () => {
    const running: CpuUser[] = [];
    for (let index = 0; index < 127; index += 1) running.push({ cpus: placeShare(cpus, 8, running), wantedCpus: 8 });
    const uses = cpus.map((cpu) => running.filter((user) => user.cpus!.includes(cpu)).length);
    expect(Math.min(...uses)).toBeGreaterThanOrEqual(5);
    expect(Math.max(...uses)).toBeLessThanOrEqual(12);
    for (const user of running) expect(user.cpus!.at(-1)! - user.cpus![0]!).toBe(7);
  });

  it('avoids those that work, not those that only wait', () => {
    const [idle, busy] = [cpus.slice(0, 8), cpus.slice(8, 124)];
    expect(placeShare(cpus, 8, [...using(20, 0, idle), ...using(1, 100, busy)])).toEqual(idle);
  });
});
