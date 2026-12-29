import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { getPriority, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HostProcessService } from '#/os/backends/node-local/hostProcessService';
import { helperFromChildProcess, ProcessStarter, type StarterHelper } from '#/os/backends/node-local/processStarter';
import { ProcessStarterHost } from '#/os/backends/node-local/processStarterHost';
import type { StarterReply, StarterRequest } from '#/os/backends/node-local/processStarterProtocol';
import { SessionShares } from '#/os/backends/node-local/sessionShare';

import { startStarter, type RunningStarter } from './starterHelper';

const PARENT_ENTRY = fileURLToPath(new URL('./fixtures/starterParent.ts', import.meta.url));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return !/^[ZX]/.test(readFileSync(`/proc/${pid}/stat`, 'latin1').split(') ')[1] ?? 'X');
}

async function textOf(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8');
}

describe.skipIf(process.platform !== 'linux')('starting commands through a helper process', () => {
  let dir: string;
  let running: RunningStarter | undefined;
  let lost: string[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'process-starter-'));
    lost = [];
  });

  afterEach(async () => {
    vi.useRealTimers();
    await running?.stop();
    running = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  async function service(): Promise<HostProcessService> {
    running = await startStarter({ onLost: (reason) => lost.push(reason) });
    return new HostProcessService({ starter: running.starter });
  }

  async function killHelper(): Promise<void> {
    const ended = once(running!.helper, 'exit');
    running!.helper.kill('SIGKILL');
    await ended;
  }

  it('makes the helper the parent of a command, but keeps a long-lived process as a direct child', async () => {
    const processes = await service();
    const parentOf = async (longLived: boolean): Promise<number> => {
      const proc = await processes.spawn('sh', ['-c', 'echo $PPID'], { longLived });
      return Number(await textOf(proc.stdout));
    };

    await expect(parentOf(false)).resolves.toBe(running!.helper.pid);
    await expect(parentOf(true)).resolves.toBe(process.pid);
  });

  it('passes on every byte of a large output', async () => {
    const processes = await service();
    const lines = 400_000;
    const proc = await processes.spawn('seq', [String(lines)]);

    const text = await textOf(proc.stdout);

    expect(text.split('\n')).toHaveLength(lines + 1);
    expect(text.endsWith(`${lines}\n`)).toBe(true);
    await expect(proc.wait()).resolves.toBe(0);
  });

  it('makes a command wait while nobody takes its output, instead of collecting all of it', async () => {
    const processes = await service();
    const proc = await processes.spawn('yes');
    const written = (): number => Number(/^wchar: (\d+)$/m.exec(readFileSync(`/proc/${proc.pid}/io`, 'utf8'))![1]);
    const [mebibyte, far] = [2 ** 20, 8 * 2 ** 20];

    let before = 0;
    await vi.waitFor(() => {
      const now = written();
      const settled = now > 0 && (now === before || now > far);
      before = now;
      expect(settled).toBe(true);
    }, { interval: 100, timeout: 20_000 });

    expect(before).toBeLessThan(mebibyte);
    await proc.kill('SIGKILL');
    await proc.wait();
  });

  it('starts the next command directly after the helper died, and lets a command that writes to a file finish', async () => {
    const processes = await service();
    const outputFile = join(dir, 'output.log');
    const gate = join(dir, 'gate');
    const proc = await processes.spawn('sh', ['-c', 'echo before; while [ ! -e "$GATE" ]; do sleep 0.05; done; echo after; exit 3'], { outputFile, env: { GATE: gate } });
    const ended = expect(proc.wait()).rejects.toThrow('its exit code is unknown because the helper process that started it ended first');
    await vi.waitFor(async () => expect(await readFile(outputFile, 'utf8')).toBe('before\n'));

    await killHelper();
    const next = await processes.spawn('sh', ['-c', 'echo $PPID; exit 4']);

    expect(Number(await textOf(next.stdout))).toBe(process.pid);
    await expect(next.wait()).resolves.toBe(4);
    expect(isAlive(proc.pid)).toBe(true);
    await (await processes.spawn('touch', [gate])).wait();
    await ended;
    await expect(readFile(outputFile, 'utf8')).resolves.toBe('before\nafter\n');
    expect(proc.exitCode).toBe(-1);
    expect(lost).toEqual(['it ended']);
  });

  it('stops a command whose output went through the helper that died, with everything it started, and says so', async () => {
    const processes = await service();
    const proc = await processes.spawn('sh', ['-c', 'sleep 60 & echo $!; wait']);
    const [line] = (await once(proc.stdout, 'data')) as [Buffer];
    const child = Number(String(line));
    const ended = expect(proc.wait()).rejects.toThrow('The command was stopped because the helper process that passed on its output ended. Run it again.');

    await killHelper();

    await ended;
    await expect(textOf(proc.stdout)).resolves.toBe('');
    await vi.waitFor(() => expect([proc.pid, child].filter(isAlive)).toEqual([]));
  });

  it('starts the commands directly that a dying helper did not get to, and runs each of them once', async () => {
    const processes = await service();
    const runs = join(dir, 'runs');
    running!.helper.kill('SIGKILL');
    while (isAlive(running!.helper.pid!)) continue;

    const commands = await Promise.all(Array.from({ length: 5 }, (_, index) => processes.spawn('sh', ['-c', `echo ${index} >> "$RUNS"; echo $PPID`], { env: { RUNS: runs } })));

    await expect(Promise.all(commands.map(async (proc) => Number(await textOf(proc.stdout))))).resolves.toEqual(Array.from({ length: 5 }, () => process.pid));
    expect((await readFile(runs, 'utf8')).trim().split('\n').toSorted()).toEqual(['0', '1', '2', '3', '4']);
  });

  it('does not run a command again when the helper died while starting it', async () => {
    let reply: (message: StarterReply) => void = () => {};
    let end = (): void => {};
    const requests: StarterRequest[] = [];
    const starter = new ProcessStarter(() => ({
      send: (request) => void requests.push(request),
      onReply: (listener) => {
        reply = listener;
      },
      onEnd: (listener) => {
        end = listener;
      },
      hold: () => {},
      kill: () => {},
    }));
    const processes = new HostProcessService({ starter });
    await (await processes.spawn('true')).wait();
    reply({ type: 'ready' });
    const started = expect(processes.spawn('touch', [join(dir, 'ran')])).rejects.toThrow('Failed to spawn "touch": the helper process that starts commands ended while it was starting this one; check whether the command ran');
    reply({ type: 'accepted', id: requests.flatMap((request) => (request.type === 'start' ? [request.id] : [])).at(-1)! });

    end();

    await started;
    expect(existsSync(join(dir, 'ran'))).toBe(false);
  });

  it('starts commands directly when there is no helper to launch, and tries again later with a growing delay', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const launch = vi.fn((): StarterHelper => helperFromChildProcess(spawn('/nonexistent/kimi', [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })));
    const processes = new HostProcessService({ starter: new ProcessStarter(launch, { onLost: (reason) => lost.push(reason) }) });
    const run = async (): Promise<number> => (await processes.spawn('true')).wait();

    await expect(run()).resolves.toBe(0);
    await vi.waitFor(() => expect(lost).toEqual(['it ended']));
    await expect(run()).resolves.toBe(0);
    expect(launch).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 30_000);
    await expect(run()).resolves.toBe(0);
    expect(launch).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(lost).toHaveLength(2));

    vi.setSystemTime(Date.now() + 30_000);
    await expect(run()).resolves.toBe(0);
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('gives up on a helper that stops answering, so that no command waits forever', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const requests: StarterRequest[] = [];
    let reply: (message: StarterReply) => void = () => {};
    const kill = vi.fn();
    const silent: StarterHelper = {
      send: (request) => void requests.push(request),
      onReply: (listener) => {
        reply = listener;
      },
      onEnd: () => {},
      hold: () => {},
      kill,
    };
    const starter = new ProcessStarter(() => silent, { onLost: (reason) => lost.push(reason) });
    const processes = new HostProcessService({ starter });
    await (await processes.spawn('true')).wait();
    reply({ type: 'ready' });
    const stuck = processes.spawn('sh', ['-c', 'echo $PPID']);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(lost).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(Number(await textOf((await stuck).stdout))).toBe(process.pid);
    expect(requests.filter(({ type }) => type === 'ping')).toHaveLength(6);
    expect(kill).toHaveBeenCalledOnce();
    expect(lost).toEqual(['it stopped answering']);
  });

  it.each([
    { keep: false, outcome: 'stops the running command and what earlier ones left behind' },
    { keep: true, outcome: 'leaves the commands running when they are meant to outlive the parent' },
  ])('ends with a parent that was killed, and $outcome', async ({ keep }) => {
    const parent: ChildProcess = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), PARENT_ENTRY, String(keep), dir], { stdio: ['ignore', 'pipe', 'inherit'] });
    const [line] = (await once(parent.stdout!, 'data')) as [Buffer];
    const { helper, running: command, child, leftover, hook } = JSON.parse(String(line)) as Record<'helper' | 'running' | 'child' | 'leftover' | 'hook', number>;
    const commands = [command, child, leftover];
    try {
      expect([helper, ...commands, hook].filter(isAlive)).toHaveLength(5);

      parent.kill('SIGKILL');

      await vi.waitFor(() => expect(isAlive(helper)).toBe(false));
      await vi.waitFor(() => expect(commands.filter(isAlive)).toEqual(keep ? commands : []));
      expect(isAlive(hook)).toBe(true);
    } finally {
      for (const pid of [command, child, leftover, hook]) if (isAlive(pid)) process.kill(pid, 'SIGKILL');
    }
  }, 30_000);

  it('lets an agent command, and everything it starts, give way to this process', async () => {
    running = await startStarter();
    const probe = 'cat /proc/self/oom_score_adj; nice; sh -c "cat /proc/self/oom_score_adj; nice"';
    const own = `${readFileSync('/proc/self/oom_score_adj', 'utf8').trim()}\n${getPriority()}\n`;
    const outputs = [];
    for (const starter of [undefined, running.starter]) {
      const processes = new HostProcessService({ starter, yieldingAgentCommands: true });
      for (const agentCommand of [true, false]) outputs.push(await textOf((await processes.spawn('bash', ['-c', probe], { agentCommand })).stdout));
    }
    const off = await textOf((await new HostProcessService().spawn('bash', ['-c', probe], { agentCommand: true })).stdout);

    expect(outputs).toEqual(['1000\n19\n1000\n19\n', own + own, '1000\n19\n1000\n19\n', own + own]);
    expect(off).toBe(own + own);
  });

  it.skipIf(!existsSync('/proc/self/autogroup'))('lowers the share of every session that gives way, and of no other', async () => {
    const pids = new Map<number, number>();
    const host = new ProcessStarterHost((reply, onSent) => {
      if (reply.type === 'started') pids.set(reply.id, reply.pid);
      onSent?.();
    }, new SessionShares());
    const share = (pid: number): string => /nice (-?\d+)/.exec(readFileSync(`/proc/${pid}/autogroup`, 'utf8'))![1]!;
    const own = share(process.pid);
    const commands = [
      { yielding: true, detached: true, expected: '19' },
      { yielding: true, detached: true, expected: '19' },
      { yielding: true, detached: false, expected: own },
      { yielding: false, detached: true, expected: '0' },
    ];
    commands.forEach(({ yielding, detached }, id) => host.handle({ type: 'start', id, command: 'sleep', args: ['60'], options: { env: { PATH: process.env['PATH']! }, detached }, agentCommand: true, yielding }));

    try {
      await vi.waitFor(() => expect(commands.map((_, id) => share(pids.get(id)!))).toEqual(commands.map(({ expected }) => expected)), { timeout: 10_000 });
      expect(share(process.pid)).toBe(own);
    } finally {
      for (const pid of pids.values()) process.kill(pid, 'SIGKILL');
    }
  });
});
