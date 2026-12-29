import { spawn, type ChildProcess } from 'node:child_process';
import { open, type FileHandle } from 'node:fs/promises';

import { killProcessTreeSync, signalLeftoverGroup } from './processTree';
import {
  OUTPUT_WINDOW_BYTES,
  type OutputStream,
  type StarterReply,
  type StarterRequest,
  type StartInput,
} from './processStarterProtocol';
import { sessionsShareCpuTime, SessionShares } from './sessionShare';

const LEFTOVER_WATCH_INTERVAL_MS = 1_000;

interface HostedCommand {
  readonly child: ChildProcess;
  readonly unconfirmed: Record<OutputStream, number>;
}

/**
 * Starts processes for a larger process, which would block its event loop for milliseconds per start:
 * a fork visits every memory mapping, and Node then waits until the child has run `exec`.
 */
export class ProcessStarterHost {
  private readonly commands = new Map<number, HostedCommand>();
  /** Process groups of agent commands that still have members, and whether their leader has exited. */
  private readonly groups = new Map<number, { leaderExited: boolean }>();
  private leftoverWatch: NodeJS.Timeout | undefined;
  private keepCommands = false;

  /** `reply` calls `onSent` once the message has left this process. */
  constructor(
    private readonly reply: (message: StarterReply, onSent?: () => void) => void,
    private readonly sessionShares: SessionShares | undefined = sessionsShareCpuTime() ? new SessionShares() : undefined,
  ) {}

  handle(request: StarterRequest): void {
    switch (request.type) {
      case 'start':
        this.reply({ type: 'accepted', id: request.id }, () => void this.start(request.id, request));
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
      case 'keepCommands':
        this.keepCommands = request.keep;
        return;
      case 'ping':
        this.reply({ type: 'pong' });
        return;
      default: {
        const unhandled: never = request;
        return unhandled;
      }
    }
  }

  /** The process that asked for the commands is gone, so nobody would stop them any more. */
  close(): void {
    if (this.keepCommands) return;
    for (const [pid, { leaderExited }] of this.groups) {
      killProcessTreeSync({ pid, parentPid: process.pid, startedAtMs: 0, leaderExited });
    }
    this.groups.clear();
  }

  private async start(id: number, { command, args, options, outputFile, agentCommand, yielding }: StartInput): Promise<void> {
    let output: FileHandle | undefined;
    try {
      if (outputFile !== undefined) output = await open(outputFile, 'w', 0o600);
      const child = spawn(command, [...args], {
        ...options,
        env: { ...options.env },
        stdio: output === undefined ? 'pipe' : ['pipe', output.fd, output.fd],
      });
      if (child.pid === undefined) {
        child.once('error', (error) => this.fail(id, error));
        return;
      }
      child.on('error', () => {});
      this.follow(id, child);
      if (agentCommand) this.watchGroup(child, child.pid);
      if (yielding && options.detached) this.lowerShare(child, child.pid);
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

  private lowerShare(child: ChildProcess, pid: number): void {
    this.sessionShares?.lower(pid);
    child.once('exit', () => this.sessionShares?.forget(pid));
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

/** Turns this process into a helper that starts commands for its parent, until the parent is gone. */
export function serveProcessStarter(): void {
  const reply = (message: StarterReply, onSent?: () => void): void => {
    if (!process.connected) return;
    process.send?.(message, undefined, undefined, (error) => {
      if (error === null) onSent?.();
    });
  };
  const host = new ProcessStarterHost(reply);
  // The terminal or a service manager can signal the whole group. The parent decides when its commands stop.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => {});
  process.on('message', (request) => host.handle(request as StarterRequest));
  process.once('disconnect', () => {
    host.close();
    process.exit();
  });
  reply({ type: 'ready' });
}
