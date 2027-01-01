import { readdir, readFile } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';

import { until } from '@moonshot-ai/testkit/fixtures';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type CpuLayout, readCpuLayout } from '#/_base/utils/cpuLayout';
import { HostProcessService } from '#/os/backends/node-local/hostProcessService';
import type { IHostProcess } from '#/os/interface/hostProcess';

vi.mock(import('#/_base/utils/cpuLayout'), async (load) => {
  const actual = await load();
  return { ...actual, readCpuLayout: vi.fn(actual.readCpuLayout) };
});

const PROBE = 'sh -c "grep Cpus_allowed_list /proc/self/status | cut -f 2"';

describe.runIf(process.platform === 'linux')('the CPUs of an agent command and of everything it starts', () => {
  afterEach(() => {
    vi.mocked(readCpuLayout).mockReset();
  });

  function open(layout: (cpus: readonly number[]) => CpuLayout | undefined, yieldingAgentCommands = true) {
    const all = readCpuLayout()!.commandCpus;
    vi.mocked(readCpuLayout).mockReturnValue(layout(all));
    const processes = new HostProcessService({ yieldingAgentCommands });
    const runOn = async (cpus?: readonly number[], agentCommand = true): Promise<string> =>
      (await text((await processes.spawn('bash', ['-c', PROBE], { agentCommand, cpus })).stdout as Readable)).trim();
    return { all, processes, runOn };
  }

  it('are those of the request', async () => {
    const { all, runOn } = open((cpus) => ({ commandCpus: cpus, keptFree: [] }));
    const everywhere = await runOn(undefined, false);
    expect(await runOn([all[1]!])).toBe(String(all[1]));
    expect(await runOn()).toBe(everywhere);
    // Such as one that was switched off meanwhile.
    expect(await runOn([100_000])).toBe(everywhere);
  });

  it('are all of them unless the request names some, also where some are left out of those to divide', async () => {
    const { all, processes, runOn } = open((cpus) => ({ commandCpus: cpus.slice(1, 2), keptFree: cpus.slice(0, 1) }));
    expect(processes.agentCommandCpus).toEqual([all[1]]);
    expect(await runOn()).toBe(await runOn(undefined, false));
    expect(await runOn()).not.toBe(String(all[1]));
  });

  it('are all of them when commands do not give way', async () => {
    const { all, processes, runOn } = open((cpus) => ({ commandCpus: cpus.slice(1, 2), keptFree: cpus.slice(0, 1) }), false);
    expect(processes.agentCommandCpus).toBeUndefined();
    expect(await runOn([all[1]!])).toBe(await runOn(undefined, false));
  });

  it('are all of them where the system does not tell which there are', async () => {
    const { processes, runOn } = open(() => undefined);
    expect(processes.agentCommandCpus).toBeUndefined();
    expect(await runOn()).toBe(await runOn(undefined, false));
  });

  it('change for running processes with all of their threads', async () => {
    const { all, processes, runOn } = open((cpus) => ({ commandCpus: cpus, keptFree: [] }));
    const everywhere = await runOn(undefined, false);
    const running = await Promise.all([1, 2].map(() => processes.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { agentCommand: true, cpus: [all[0]!] })));
    const threadsOf = async ({ pid }: IHostProcess): Promise<string[]> =>
      Promise.all((await readdir(`/proc/${String(pid)}/task`)).map(async (thread) => {
        const status = await readFile(`/proc/${String(pid)}/task/${thread}/status`, 'utf8').catch(() => '');
        return /^Cpus_allowed_list:\s+(\S+)$/m.exec(status)?.[1] ?? 'ended';
      }));
    try {
      await until('both processes to start their threads on the one CPU', async () =>
        (await Promise.all(running.map(threadsOf))).every((threads) => threads.length > 4 && threads.every((cpus) => cpus === String(all[0]))));
      await processes.moveProcesses([running[0]!.pid, 2 ** 22 + 1], all);
      expect(new Set(await threadsOf(running[0]!))).toEqual(new Set([everywhere]));
      expect(new Set(await threadsOf(running[1]!))).toEqual(new Set([String(all[0])]));
    } finally {
      for (const one of running) await one.kill('SIGKILL');
    }
  });
});
