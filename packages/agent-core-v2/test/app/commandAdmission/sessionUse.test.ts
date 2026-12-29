import { spawn } from 'node:child_process';

import { until } from '@moonshot-ai/testkit/fixtures';
import { expect, it } from 'vitest';

import { measureSessions } from '#/app/commandAdmission/sessionUse';

const MB = 1024 ** 2;

it.runIf(process.platform === 'linux')('adds up what all processes of a command take, and nothing of other commands', async () => {
  const fill = (mb: number): string => `${process.execPath} -e 'const kept = Buffer.alloc(${String(mb)} * 2 ** 20, 1); setTimeout(() => kept, 60000)'`;
  const commands = [`${fill(120)} & ${fill(60)}`, 'sleep 60', 'sleep 60 & while :; do :; done'].map((command) => spawn('/bin/sh', ['-c', command], { detached: true, stdio: 'ignore' }));
  const [filling, sleeping, spinning] = commands.map(({ pid }) => pid!) as [number, number, number];
  try {
    const uses = await until('both processes to fill their memory', () => {
      const measured = measureSessions(new Set([filling, sleeping, spinning]));
      return (measured.get(filling)?.bytes ?? 0) > 180 * MB && measured;
    });
    expect(uses.get(filling)!.bytes).toBeLessThan(400 * MB);
    expect(uses.get(filling)!.cpuMs).toBeGreaterThan(0);
    expect(uses.get(sleeping)!.bytes).toBeLessThan(5 * MB);
    expect([uses.get(sleeping)!.working, uses.get(spinning)!.working]).toEqual([false, true]);
    expect([...measureSessions(new Set([sleeping])).keys()]).toEqual([sleeping]);
  } finally {
    for (const pid of [filling, sleeping, spinning]) process.kill(-pid, 'SIGKILL');
  }
});
