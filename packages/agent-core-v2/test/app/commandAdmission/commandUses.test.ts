import { expect, it } from 'vitest';

import { type CommandRun, CommandUses } from '#/app/commandAdmission/commandUses';

const run = (peakBytes: number | undefined, rest: Partial<CommandRun> = {}): CommandRun => ({ peakBytes, cpus: undefined, quick: false, ...rest });

it('goes by what a kind took alone, and by what it took beside others only until then', () => {
  const uses = new CommandUses();
  uses.learn(['git add', 'pnpm build'], run(9000));
  expect([uses.peakBytesOf('git add'), uses.peakBytesOf('pnpm build')]).toEqual([9000, 9000]);
  uses.learn(['git add'], run(10));
  uses.learn(['git add', 'pnpm build'], run(9000));
  expect([uses.peakBytesOf('git add'), uses.peakBytesOf('pnpm build')]).toEqual([10, 9000]);
});

it('knows the most that one of the last eight took, and nothing when none was measured', () => {
  const uses = new CommandUses();
  uses.learn(['make'], run(undefined));
  expect([uses.peakBytesOf('make'), uses.peakBytesOf('ninja')]).toEqual([undefined, undefined]);
  for (const peak of [500, 1, 2, 3, 4, 5, 6, 7]) uses.learn(['make'], run(peak));
  uses.learn(['make'], run(undefined));
  expect(uses.peakBytesOf('make')).toBe(500);
  uses.learn(['make'], run(8));
  expect(uses.peakBytesOf('make')).toBe(8);
});

it('counts how often in a row a kind was quick, whatever ran beside it', () => {
  const uses = new CommandUses();
  expect(uses.quickRunsOf('git add')).toBeUndefined();
  uses.learn(['git add'], run(undefined, { quick: true }));
  uses.learn(['git add', 'git commit'], run(undefined, { quick: true }));
  uses.learn(['git add', 'pnpm build'], run(9000));
  expect(['git add', 'git commit', 'pnpm build'].map((kind) => uses.quickRunsOf(kind))).toEqual([2, 1, 0]);
  uses.learn(['git add'], run(10));
  expect(uses.quickRunsOf('git add')).toBe(0);
});

it('knows how many CPUs a kind needs, mostly from the last ones', () => {
  const uses = new CommandUses();
  uses.learn(['make'], run(1, { cpus: 8 }));
  uses.learn(['make'], run(1));
  expect(uses.cpusOf('make')).toBe(8);
  uses.learn(['make'], run(1, { cpus: 2 }));
  expect(uses.cpusOf('make')).toBe(5);
});

it('forgets the kinds that have not run for longest', () => {
  const uses = new CommandUses();
  for (let index = 0; index < 1000; index += 1) uses.learn([`tool-${String(index)}`], run(1));
  uses.learn(['tool-0'], run(2));
  uses.learn(['tool-1000'], run(3));
  expect(['tool-0', 'tool-1', 'tool-2', 'tool-1000'].map((kind) => uses.peakBytesOf(kind))).toEqual([2, undefined, 1, 3]);
});
