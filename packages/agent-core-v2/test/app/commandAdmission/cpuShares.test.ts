import { describe, expect, it } from 'vitest';

import { addLoad, type CpuShare, type CpuUser, fairShare, loadOn, placeShare, wholeShare } from '#/app/commandAdmission/cpuShares';

const using = (count: number, wantedCpus?: number, share?: CpuShare): CpuUser[] => Array.from({ length: count }, () => ({ share, wantedCpus }));
const repeat = (count: number, need: number): number[] => Array.from({ length: count }, () => need);
const ALL = Number.POSITIVE_INFINITY;

it.each([
  { beside: 'nothing', needs: [], share: 124 },
  { beside: 'one that uses all it has', needs: [ALL], share: 62 },
  { beside: 'thirty that need one CPU each', needs: repeat(30, 1), share: 94 },
  { beside: 'thirty that need one CPU each, and one that uses all it has', needs: [ALL, ...repeat(30, 1)], share: 47 },
  { beside: 'one that needs less than an equal share, and one that needs more', needs: [100, 24], share: 50 },
  { beside: 'many that only wait', needs: repeat(200, 0), share: 124 },
  { beside: '126 that use all they have', needs: repeat(126, ALL), share: 124 / 127 },
])('a command gets $share of 124 CPUs beside $beside', ({ needs, share }) => {
  expect(fairShare(needs, 124)).toBeCloseTo(share);
});

it.each([
  { cpus: 0.97, most: 124, whole: 8 },
  { cpus: 47, most: 124, whole: 48 },
  { cpus: 124, most: 124, whole: 124 },
  { cpus: 1, most: 4, whole: 4 },
])('a share of $cpus out of $most CPUs is rounded to $whole', ({ cpus, most, whole }) => {
  expect(wholeShare(cpus, most)).toBe(whole);
});

describe('the place of a share', () => {
  const place = (size: number, running: readonly CpuUser[], cpus = 124): CpuShare | undefined => placeShare(loadOn(cpus, running), size);

  it('is everywhere when it is large enough', () => {
    expect(place(124, [])).toBeUndefined();
    expect(place(4, using(100), 4)).toBeUndefined();
  });

  it('is spread evenly over the CPUs for 127 commands', () => {
    const running: CpuUser[] = [];
    for (let index = 0; index < 127; index += 1) running.push({ share: place(8, running), wantedCpus: 8 });
    const uses = Array.from({ length: 124 }, (_, cpu) => running.filter(({ share }) => cpu >= share!.start && cpu < share!.start + share!.size).length);
    expect(Math.min(...uses)).toBeGreaterThanOrEqual(5);
    expect(Math.max(...uses)).toBeLessThanOrEqual(12);
    expect(new Set(running.map(({ share }) => share!.size))).toEqual(new Set([8]));
  });

  it('avoids those that work, not those that only wait', () => {
    const [idle, busy] = [{ start: 0, size: 8 }, { start: 8, size: 116 }];
    expect(place(8, [...using(20, 0, idle), ...using(1, 100, busy)])).toEqual(idle);
  });

  it('can be where the command itself was', () => {
    const [first, second] = [{ share: { start: 0, size: 8 }, wantedCpus: 8 }, { share: { start: 8, size: 116 }, wantedCpus: 58 }];
    const load = loadOn(124, [first, second]);
    addLoad(load, first, -1);
    expect(placeShare(load, 8)).toEqual(first.share);
  });
});
