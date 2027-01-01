import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { until } from '@moonshot-ai/testkit/fixtures';
import { describe, expect, it } from 'vitest';

import { SessionMeter } from '#/app/commandAdmission/sessionUse';

const MB = 1024 ** 2;

describe.runIf(process.platform === 'linux')('SessionMeter', () => {
  async function running<T>(commands: readonly string[], check: (pids: readonly number[]) => Promise<T>): Promise<T> {
    const pids = commands.map((command) => spawn('/bin/sh', ['-c', command], { detached: true, stdio: 'ignore' }).pid!);
    try {
      return await check(pids);
    } finally {
      for (const pid of pids) process.kill(-pid, 'SIGKILL');
    }
  }

  it('adds up what all processes of a command take, and nothing of other commands', async () => {
    const fill = (mb: number): string => `${process.execPath} -e 'const kept = Buffer.alloc(${String(mb)} * 2 ** 20, 1); setTimeout(() => kept, 60000)'`;
    const spin = 'while :; do :; done';
    await running([`${fill(120)} & ${fill(60)}`, 'sleep 60', `sleep 60 & (${spin}) & ${spin}`], async ([filling, sleeping, spinning]) => {
      const meter = new SessionMeter();
      const uses = await until('both processes to fill their memory, and both loops to run', async () => {
        const measured = (await meter.measure(new Set([filling!, sleeping!, spinning!]))).uses;
        return (measured.get(filling!)?.bytes ?? 0) > 180 * MB && measured.get(spinning!)?.runnable === 2 && measured;
      });
      expect(uses.get(filling!)!.bytes).toBeLessThan(400 * MB);
      expect(uses.get(filling!)!.cpuMs).toBeGreaterThan(0);
      expect(uses.get(sleeping!)!.bytes).toBeLessThan(5 * MB);
      expect(uses.get(sleeping!)).toMatchObject({ runnable: 0, working: false });
      expect(uses.get(spinning!)!.working).toBe(true);
      expect([...(await meter.measure(new Set([sleeping!]))).uses.keys()]).toEqual([sleeping]);
    });
  });

  it('names each process with the CPUs that it may use', async () => {
    await running(['taskset -c 0 sleep 60 & exec sleep 60'], async ([pid]) => {
      const processes = await until('both processes to run where they belong', async () => {
        const found = (await new SessionMeter().measure(new Set([pid!]))).uses.get(pid!)?.processes ?? [];
        return found.length === 2 && found.some(({ cpus }) => cpus === '0') && found;
      });
      const everywhere = /^Cpus_allowed_list:\s+(\S+)$/m.exec(readFileSync('/proc/self/status', 'utf8'))![1];
      expect(processes.find((process) => process.pid === pid)?.cpus).toBe(everywhere);
    });
  });

  it('lets other work run in between, and finds the same', async () => {
    await running(['sleep 60 & sleep 60 & sleep 60'], async ([pid]) => {
      const leaders = new Set([pid!]);
      const inOneSlice = await until('the command to start all of its processes', async () => {
        const measured = await new SessionMeter(60_000).measure(leaders);
        return (measured.uses.get(pid!)?.bytes ?? 0) > 0 && measured;
      });
      let turns = 0;
      const count = (): void => {
        turns += 1;
        counting = setImmediate(count);
      };
      let counting = setImmediate(count);
      const { uses, tookMs } = await new SessionMeter(0).measure(leaders);
      clearImmediate(counting);
      expect([...uses.keys()]).toEqual([...inOneSlice.uses.keys()]);
      expect(turns).toBeGreaterThan(4);
      expect(tookMs).toBeGreaterThan(0);
    });
  });
});
