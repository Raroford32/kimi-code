import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';

import { killProcessTreeSync } from './processTree';
import { OUTPUT_WINDOW_BYTES, type OutputStream, type ProcessReply, type StarterRequest } from './processStarterProtocol';

const CONFIRM_AFTER_BYTES = OUTPUT_WINDOW_BYTES / 4;
const END_POLL_INTERVAL_MS = 250;

/** The part of Node's `ChildProcess` through which a started process is used. */
export interface StartedProcess {
  readonly pid?: number;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  on(event: 'exit', listener: (code: number | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'spawn', listener: () => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  off(event: 'spawn', listener: () => void): unknown;
  off(event: 'error', listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
  unref(): void;
}

/** The helper did not get to the request, so the command can safely be started in another way. */
export class NotStartedError extends Error {}

export interface ForwardedProcessOptions {
  readonly hasOutput: boolean;
  readonly send: (request: StarterRequest) => void;
  /** Nothing more will come for this process. */
  readonly onSettled: () => void;
  readonly onUnref: () => void;
}

/** A process that a helper started and reports about. */
export class ForwardedProcess extends EventEmitter implements StartedProcess {
  pid: number | undefined;
  readonly stdin: Writable;
  readonly stdout: ForwardedOutput | null;
  readonly stderr: ForwardedOutput | null;
  private readonly open: Set<OutputStream>;
  private accepted = false;
  private inputClosed = false;
  private exited = false;

  constructor(
    private readonly id: number,
    private readonly options: ForwardedProcessOptions,
  ) {
    super();
    // An error that nobody listens for would throw, and keep the other processes of a lost helper from ending.
    this.on('error', () => {});
    this.open = new Set(options.hasOutput ? ['stdout', 'stderr'] : []);
    this.stdout = options.hasOutput ? this.output('stdout') : null;
    this.stderr = options.hasOutput ? this.output('stderr') : null;
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        if (!this.exited) options.send({ type: 'input', id, chunk });
        callback();
      },
      final: (callback) => {
        this.closeInput();
        callback();
      },
      destroy: (error, callback) => {
        this.closeInput();
        callback(error);
      },
    });
  }

  handle(reply: ProcessReply): void {
    switch (reply.type) {
      case 'accepted':
        this.accepted = true;
        return;
      case 'started':
        this.pid = reply.pid;
        this.emit('spawn');
        return;
      case 'failed':
        this.options.onSettled();
        this.emit('error', Object.assign(new Error(reply.message), { code: reply.code }));
        return;
      case 'output':
        this[reply.stream]?.receive(reply.chunk);
        return;
      case 'outputEnd':
        this.closeOutput(reply.stream);
        this[reply.stream]?.finish();
        return;
      case 'exited':
        this.exited = true;
        this.stdin.destroy();
        this.emit('exit', reply.code);
        this.settleWhenDone();
        return;
      default: {
        const unhandled: never = reply;
        return unhandled;
      }
    }
  }

  /** The helper is gone, so nobody reports about this process any more. */
  lose(): void {
    const { pid } = this;
    if (pid === undefined) {
      this.emit('error', this.accepted
        ? new Error('the helper process that starts commands ended while it was starting this one; check whether the command ran before you run it again')
        : new NotStartedError('the helper process that starts commands ended before it got to this one'));
      return;
    }
    const outputWasCut = this.open.size > 0;
    for (const stream of ['stdout', 'stderr'] as const) {
      this.open.delete(stream);
      this[stream]?.finish();
    }
    if (this.exited) return;
    if (outputWasCut) {
      killProcessTreeSync({ pid, parentPid: process.pid, startedAtMs: 0 });
      this.fail('The command was stopped because the helper process that passed on its output ended. Run it again.');
      return;
    }
    const poll = setInterval(() => {
      if (isRunning(pid)) return;
      clearInterval(poll);
      this.fail('The command has ended, but its exit code is unknown because the helper process that started it ended first. Check its output.');
    }, END_POLL_INTERVAL_MS).unref();
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.pid === undefined || this.exited) return false;
    try {
      return process.kill(this.pid, signal);
    } catch {
      return false;
    }
  }

  unref(): void {
    this.options.onUnref();
  }

  private fail(message: string): void {
    this.exited = true;
    this.stdin.destroy();
    this.emit('error', new Error(message));
    this.emit('exit', null);
  }

  private output(stream: OutputStream): ForwardedOutput {
    return new ForwardedOutput(
      (bytes) => {
        if (this.open.has(stream)) this.options.send({ type: 'received', id: this.id, stream, bytes });
      },
      () => {
        if (!this.open.has(stream)) return;
        if (this.pid !== undefined) this.options.send({ type: 'closeOutput', id: this.id, stream });
        this.closeOutput(stream);
      },
    );
  }

  private closeInput(): void {
    if (this.inputClosed) return;
    this.inputClosed = true;
    if (this.pid !== undefined && !this.exited) this.options.send({ type: 'closeInput', id: this.id });
  }

  private closeOutput(stream: OutputStream): void {
    if (this.open.delete(stream)) this.settleWhenDone();
  }

  private settleWhenDone(): void {
    if (this.exited && this.open.size === 0) this.options.onSettled();
  }
}

class ForwardedOutput extends Readable {
  private unconfirmed = 0;

  constructor(
    private readonly confirm: (bytes: number) => void,
    private readonly closeSource: () => void,
  ) {
    super({ highWaterMark: OUTPUT_WINDOW_BYTES / 2 });
  }

  receive(chunk: Uint8Array): void {
    if (this.destroyed) return;
    this.unconfirmed += chunk.length;
    if (this.push(chunk)) this.confirmReceived();
  }

  finish(): void {
    if (!this.destroyed && !this.readableEnded) this.push(null);
  }

  override _read(): void {
    this.confirmReceived();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.closeSource();
    callback(error);
  }

  private confirmReceived(): void {
    if (this.unconfirmed < CONFIRM_AFTER_BYTES) return;
    this.confirm(this.unconfirmed);
    this.unconfirmed = 0;
  }
}

function isRunning(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'latin1');
    return !/^[ZX]/.test(stat.slice(stat.lastIndexOf(')') + 2));
  } catch {
    return false;
  }
}
