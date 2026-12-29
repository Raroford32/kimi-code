import { runSwarmLoad, type SwarmLoad, type SwarmLoadResult, type SwarmRound } from '@moonshot-ai/testkit/load';
import { beforeAll, describe, expect, it } from 'vitest';

import { PerfReport } from '../support/perf-metrics';
import { ratio } from '../support/perf-stats';

const SMALL = 16;
const LARGE = 128;
const LARGE_ROUNDS = 4;
const MEMBER_COST_LIMIT = 1.3;
const KEPT_MEMORY_LIMIT = 1.3;
const LOAD: SwarmLoad = {
  members: LARGE,
  rounds: [SMALL, SMALL, ...Array.from({ length: LARGE_ROUNDS }, () => LARGE)],
  member: {
    toolSteps: 5,
    firstTokenMs: 500,
    deltasPerStep: 80,
    log: { every: 16, bytes: 2 * 1024 * 1024, lineBytes: 256, intervalMs: 0.2 },
  },
  limitMs: 25 * 60_000,
};

describe.skipIf(process.platform !== 'linux')('swarm performance', () => {
  const report = new PerfReport('swarm');
  let result: SwarmLoadResult;
  let small: SwarmRound;
  let large: SwarmRound;
  let last: SwarmRound;
  let memberCost = 0;
  let keptMemory = 0;

  beforeAll(async () => {
    result = (await runSwarmLoad({
      name: 'perf',
      load: LOAD,
      env: { KIMI_CODE_AGENT_SWARM_MAX_SUBAGENTS: String(LARGE), KIMI_CODE_SUBAGENT_SCOPE_CACHE_SIZE: '32' },
      onProgress: (line) => process.stderr.write(`${line}\n`),
    })).result;
    if (result.ending !== 'finished') throw new Error(`The swarms did not finish (${result.ending}): ${result.failure ?? 'no reason recorded'}`);
    [, small, large] = result.rounds as [SwarmRound, SwarmRound, SwarmRound];
    last = result.rounds.at(-1)!;
    memberCost = ratio(large.mainThreadSeconds / LARGE, small.mainThreadSeconds / SMALL);
    keptMemory = ratio(last.heapAfterCollectionMiB!, large.heapAfterCollectionMiB!);
    const labels = { small: String(SMALL), large: String(LARGE), rounds: String(LARGE_ROUNDS) };
    report.add({ name: 'swarm.member_cost.growth', value: memberCost, unit: 'ratio', kind: 'ratio', labels });
    report.add({ name: 'swarm.kept_memory.growth', value: keptMemory, unit: 'ratio', kind: 'ratio', labels });
    for (const [name, round] of [['small', small], ['large', large], ['last', last]] as const) {
      report.add({ name: `swarm.${name}.main_thread_per_member`, value: (round.mainThreadSeconds * 1_000) / round.account.members, unit: 'ms', kind: 'wallclock', labels });
      report.add({ name: `swarm.${name}.health_p99`, value: round.health.p99, unit: 'ms', kind: 'wallclock', labels });
      report.add({ name: `swarm.${name}.total`, value: round.totalMs, unit: 'ms', kind: 'wallclock', labels });
      report.add({ name: `swarm.${name}.kept_memory`, value: round.heapAfterCollectionMiB!, unit: 'MiB', kind: 'wallclock', labels });
    }
    report.add({ name: 'swarm.health.over_800_ms', value: result.health.load.timeouts, unit: 'probes', kind: 'wallclock', labels });
    report.add({ name: 'swarm.rss.peak', value: result.memory.rssPeakMiB, unit: 'MiB', kind: 'wallclock', labels });
    await report.write();
  });

  it('spends about as much of the main thread on a member of a large swarm as on one of a small swarm', () => {
    expect(
      memberCost,
      `Main thread per member: ${small.mainThreadSeconds / SMALL} s with ${SMALL} members, ${large.mainThreadSeconds / LARGE} s with ${LARGE}; growth ${memberCost}, limit ${MEMBER_COST_LIMIT}; inspect work that one member's events cause for all the others`,
    ).toBeLessThanOrEqual(MEMBER_COST_LIMIT);
  });

  it('keeps about as much memory after four large swarms as after one', () => {
    expect(
      keptMemory,
      `Heap after a collection: ${large.heapAfterCollectionMiB} MiB after one large swarm, ${last.heapAfterCollectionMiB} MiB after ${LARGE_ROUNDS}; growth ${keptMemory}, limit ${KEPT_MEMORY_LIMIT}; inspect what a finished member leaves behind`,
    ).toBeLessThanOrEqual(KEPT_MEMORY_LIMIT);
  });

  it('accounts for every member of every swarm and leaves no process behind', () => {
    expect(result.rounds.map(({ account }) => ({ rows: account.result?.rows, missing: account.result?.missing, duplicates: account.result?.duplicates, ended: account.frames.ended, endedTwice: account.frames.endedTwice })))
      .toEqual(LOAD.rounds!.map((members) => ({ rows: members, missing: 0, duplicates: 0, ended: members, endedTwice: 0 })));
    expect(result.processes.leftAfterShutdown).toEqual([]);
    expect(result.shutdown.problem).toBeUndefined();
  });
});
