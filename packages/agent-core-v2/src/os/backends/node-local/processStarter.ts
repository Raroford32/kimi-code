import type { ChildProcess } from 'node:child_process';

import { ForwardedProcess, type StartedProcess } from './forwardedProcess';
import type { StarterReply, StarterRequest, StartInput } from './processStarterProtocol';

const RELAUNCH_DELAY_MS = 30_000;
// A machine that runs out of memory can keep the helper from answering for a while. Giving up on it costs running commands.
const HEARTBEAT_INTERVAL_MS = 10_000;
const HEARTBEATS_BEFORE_GIVING_UP = 6;

/** The helper as this process sees it: something to send requests to that can end at any time. */
export interface StarterHelper {
  send(request: StarterRequest): void;
  onReply(listener: (reply: StarterReply) => void): void;
  onEnd(listener: () => void): void;
  /** Whether the helper keeps this process alive. */
  hold(held: boolean): void;
  kill(): void;
}

export interface ProcessStarterOptions {
  /** Called when a helper could not be launched, ended or stopped answering. */
  readonly onLost?: (reason: string) => void;
}

/**
 * Starts commands through a small helper process, so that a start does not block this one.
 * Whenever there is no working helper, `start` returns undefined and the caller starts the command itself.
 */
export class ProcessStarter {
  private readonly processes = new Map<number, ForwardedProcess>();
  private readonly held = new Set<number>();
  private helper: StarterHelper | undefined;
  private ready = false;
  private losses = 0;
  private relaunchAt = 0;
  private nextId = 0;
  private heartbeat: NodeJS.Timeout | undefined;
  private unansweredHeartbeats = 0;
  private keepCommands = false;

  constructor(
    private readonly launch: () => StarterHelper,
    private readonly options: ProcessStarterOptions = {},
  ) {}

  /** Launches the helper ahead of the first command, which does not wait for it. */
  prepare(): void {
    if (this.helper === undefined) this.launchHelper();
  }

  start(input: StartInput): StartedProcess | undefined {
    this.prepare();
    const { helper } = this;
    if (helper === undefined || !this.ready) return undefined;
    const id = this.nextId++;
    const process = new ForwardedProcess(id, {
      hasOutput: input.outputFile === undefined,
      send: (request) => helper.send(request),
      onSettled: () => this.forget(id),
      onUnref: () => this.release(id),
    });
    this.processes.set(id, process);
    this.held.add(id);
    helper.hold(true);
    this.watchHelper(helper);
    helper.send({ type: 'start', id, ...input });
    return process;
  }

  /** Whether commands go on running when this process ends without stopping them. */
  setKeepCommands(keep: boolean): void {
    this.keepCommands = keep;
    if (this.ready) this.helper?.send({ type: 'keepCommands', keep });
  }

  private launchHelper(): void {
    if (Date.now() < this.relaunchAt) return;
    let helper: StarterHelper;
    try {
      helper = this.launch();
    } catch (error) {
      this.scheduleRelaunch(`it could not be launched: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    this.helper = helper;
    helper.hold(false);
    helper.onEnd(() => this.lose(helper, 'it ended'));
    helper.onReply((reply) => {
      if (this.helper === helper) this.handle(helper, reply);
    });
  }

  private handle(helper: StarterHelper, reply: StarterReply): void {
    this.unansweredHeartbeats = 0;
    switch (reply.type) {
      case 'ready':
        this.ready = true;
        helper.send({ type: 'keepCommands', keep: this.keepCommands });
        return;
      case 'pong':
        return;
      default:
        this.processes.get(reply.id)?.handle(reply);
    }
  }

  private lose(helper: StarterHelper, reason: string): void {
    if (this.helper !== helper) return;
    this.helper = undefined;
    this.ready = false;
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    helper.kill();
    const running = [...this.processes.values()];
    this.processes.clear();
    this.held.clear();
    this.scheduleRelaunch(reason);
    for (const process of running) process.lose();
  }

  private scheduleRelaunch(reason: string): void {
    this.relaunchAt = Date.now() + RELAUNCH_DELAY_MS * 2 ** this.losses;
    this.losses += 1;
    this.options.onLost?.(reason);
  }

  /** A helper that hangs would leave its commands without an end, so it has to answer while it has any. */
  private watchHelper(helper: StarterHelper): void {
    this.heartbeat ??= setInterval(() => {
      if (this.processes.size === 0) {
        clearInterval(this.heartbeat);
        this.heartbeat = undefined;
        this.unansweredHeartbeats = 0;
      } else if (this.unansweredHeartbeats >= HEARTBEATS_BEFORE_GIVING_UP) {
        this.lose(helper, 'it stopped answering');
      } else {
        this.unansweredHeartbeats += 1;
        helper.send({ type: 'ping' });
      }
    }, HEARTBEAT_INTERVAL_MS).unref();
  }

  private forget(id: number): void {
    this.processes.delete(id);
    this.release(id);
  }

  private release(id: number): void {
    if (this.held.delete(id) && this.held.size === 0) this.helper?.hold(false);
  }
}

export function helperFromChildProcess(child: ChildProcess): StarterHelper {
  child.on('error', () => {});
  child.unref();
  return {
    // Node reports a message to a process that has just died as sent, so the outcome says nothing.
    send: (request) => void child.send(request, () => {}),
    onReply: (listener) => void child.on('message', (reply) => listener(reply as StarterReply)),
    onEnd: (listener) => {
      child.once('disconnect', listener);
      child.once('error', listener);
      child.once('exit', listener);
    },
    hold: (held) => {
      if (held) child.channel?.ref();
      else child.channel?.unref();
    },
    kill: () => void child.kill('SIGKILL'),
  };
}
