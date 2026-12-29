import { spawn, type ChildProcess } from 'node:child_process';
import { open, type FileHandle } from 'node:fs/promises';

import { killProcessTreeSync, signalLeftoverGroup } from './processTree';
import {
  OUTPUT_WINDOW_BYTES,
  type OutputStream,
  type StarterReply,
  type StarterRequest,
  type StartRequest,
} from './processStarterProtocol';

const LEFTOVER_WATCH_INTERVAL_MS = 1_000;

interface HostedCommand {
  readonly child: ChildProcess;
  readonly unconfirmed: Record<OutputStream, number>;
}

/**
 * Starts processes for a larger process, which would block its event loop for milliseconds per start:
 * a fork visits every memory mapping, and Node waits until the child has run `exec`.
 */
export class ProcessStarterHost {
  private readonly commands = new Map<number, HostedCommand>();
  /** Process groups of agent commands that still have members, and whether their leader has exited. */
  private readonly groups = new Map<number, { leaderExited: boolean }>();
  private leftoverWatch: NodeJS.Timeout | undefined;

  constructor(private readonly reply: (message: StarterReply) => void) {}

  handle(request: StarterRequest): void {
    switch (request.type) {
      case 'start':
        void this.start(request);
        return;
      case 'input':
        this.commands.get(request.id)?.child.stdin?.write(request.chunk);
        return;
      case 'closeInput':
        this.commands.get(request.id)?.child.stdin?.end();
        return;
      case 'received':
        this.confirm(request.id, request.stream, request.bytes);
        return;
      case 'closeOutput':
        this.commands.get(request.id)?.child[request.stream]?.destroy();
        return;
      default: {
        const unhandled: never = request;
        return unhandled;
      }
    }
  }

  /** Ends every agent command that is still running, and whatever earlier ones left behind. */
  killAgentCommands(): void {
    for (const [pid, { leaderExited }] of this.groups) {
      killProcessTreeSync({ pid, parentPid: process.pid, startedAtMs: 0, leaderExited });
    }
    this.groups.clear();
  }

  private async start({ id, command, args, options, outputFile, agentCommand }: StartRequest): Promise<void> {
    let output: FileHandle | undefined;
    try {
      if (outputFile !== undefined) output = await open(outputFile, 'w', 0o600);
      const child = spawn(command, [...args], {
        ...options,
        env: { ...options.env },
        stdio: output === undefined ? 'pipe' : ['pipe', output.fd, output.fd],
      });
      child.once('error', (error) => this.fail(id, error));
      if (child.pid === undefined) return;
      this.follow(id, child);
      if (agentCommand) this.watchGroup(child, child.pid);
      this.reply({ type: 'started', id, pid: child.pid });
    } catch (error) {
      this.fail(id, error);
    } finally {
      await output?.close();
    }
  }

  private fail(id: number, error: unknown): void {
    const { message, code } = error as NodeJS.ErrnoException;
    this.reply({ type: 'failed', id, message, code });
  }

  private follow(id: number, child: ChildProcess): void {
    const command: HostedCommand = { child, unconfirmed: { stdout: 0, stderr: 0 } };
    this.commands.set(id, command);
    child.stdin?.on('error', () => {});
    for (const stream of ['stdout', 'stderr'] as const) {
      const source = child[stream];
      if (source === null) continue;
      source.on('error', () => {});
      source.on('data', (chunk: Buffer) => {
        command.unconfirmed[stream] += chunk.length;
        if (command.unconfirmed[stream] >= OUTPUT_WINDOW_BYTES) source.pause();
        this.reply({ type: 'output', id, stream, chunk });
      });
      source.once('close', () => this.reply({ type: 'outputEnd', id, stream }));
    }
    child.once('exit', (code) => this.reply({ type: 'exited', id, code }));
    child.once('close', () => this.commands.delete(id));
  }

  private confirm(id: number, stream: OutputStream, bytes: number): void {
    const command = this.commands.get(id);
    if (command === undefined) return;
    command.unconfirmed[stream] -= bytes;
    if (command.unconfirmed[stream] < OUTPUT_WINDOW_BYTES) command.child[stream]?.resume();
  }

  private watchGroup(child: ChildProcess, pid: number): void {
    const group = { leaderExited: false };
    this.groups.set(pid, group);
    child.once('exit', () => {
      group.leaderExited = true;
      if (signalLeftoverGroup(pid, 0)) this.watchLeftovers();
      else this.groups.delete(pid);
    });
  }

  // Let go of a group as soon as it empties, before the system can hand out its id again.
  private watchLeftovers(): void {
    this.leftoverWatch ??= setInterval(() => {
      let left = false;
      for (const [pid, { leaderExited }] of this.groups) {
        if (!leaderExited) continue;
        if (signalLeftoverGroup(pid, 0)) left = true;
        else this.groups.delete(pid);
      }
      if (left) return;
      clearInterval(this.leftoverWatch);
      this.leftoverWatch = undefined;
    }, LEFTOVER_WATCH_INTERVAL_MS).unref();
  }
}
