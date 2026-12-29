import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';

import { OUTPUT_WINDOW_BYTES, type OutputStream, type StarterReply, type StarterRequest, type StartOptions } from './processStarterProtocol';

const CONFIRM_AFTER_BYTES = OUTPUT_WINDOW_BYTES / 4;

/** The part of Node's `ChildProcess` that a started process is used through. */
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

export interface StartInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: StartOptions;
  readonly outputFile?: string;
  readonly agentCommand: boolean;
}

/** Asks a `ProcessStarterHost` in another process to start commands. */
export class ProcessStarterClient {
  private readonly children = new Map<number, ForwardedProcess>();
  private nextId = 0;
  private closed = false;

  constructor(private readonly send: (request: StarterRequest) => void) {}

  start(input: StartInput): StartedProcess {
    const id = this.nextId++;
    const child = new ForwardedProcess(id, input.outputFile === undefined, this.send, () => this.children.delete(id));
    if (this.closed) {
      queueMicrotask(() => child.lose());
      return child;
    }
    this.children.set(id, child);
    this.send({ type: 'start', id, ...input });
    return child;
  }

  handle(reply: StarterReply): void {
    this.children.get(reply.id)?.handle(reply);
  }

  /** The starter is gone: nobody will report how its processes end. */
  close(): void {
    this.closed = true;
    for (const child of this.children.values()) child.lose();
    this.children.clear();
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

class ForwardedProcess extends EventEmitter implements StartedProcess {
  pid: number | undefined;
  readonly stdin: Writable;
  readonly stdout: ForwardedOutput | null;
  readonly stderr: ForwardedOutput | null;
  private readonly open: Set<OutputStream>;
  private exited = false;

  constructor(
    id: number,
    hasOutput: boolean,
    send: (request: StarterRequest) => void,
    private readonly forget: () => void,
  ) {
    super();
    this.open = new Set(hasOutput ? ['stdout', 'stderr'] : []);
    const output = (stream: OutputStream): ForwardedOutput => new ForwardedOutput(
      (bytes) => {
        if (this.open.has(stream)) send({ type: 'received', id, stream, bytes });
      },
      () => {
        if (!this.open.has(stream)) return;
        if (this.pid !== undefined) send({ type: 'closeOutput', id, stream });
        this.closeStream(stream);
      },
    );
    this.stdout = hasOutput ? output('stdout') : null;
    this.stderr = hasOutput ? output('stderr') : null;
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        if (!this.exited) send({ type: 'input', id, chunk });
        callback();
      },
      final: (callback) => {
        if (!this.exited) send({ type: 'closeInput', id });
        callback();
      },
      destroy: (error, callback) => {
        if (this.pid !== undefined && !this.exited && !this.stdin.writableFinished) send({ type: 'closeInput', id });
        callback(error);
      },
    });
  }

  handle(reply: StarterReply): void {
    switch (reply.type) {
      case 'started':
        this.pid = reply.pid;
        this.emit('spawn');
        return;
      case 'failed':
        this.forget();
        this.emit('error', Object.assign(new Error(reply.message), { code: reply.code }));
        return;
      case 'output':
        this[reply.stream]?.receive(reply.chunk);
        return;
      case 'outputEnd':
        this.closeStream(reply.stream);
        this[reply.stream]?.finish();
        return;
      case 'exited':
        this.end(reply.code);
        return;
      default: {
        const unhandled: never = reply;
        return unhandled;
      }
    }
  }

  lose(): void {
    if (this.pid === undefined) {
      this.emit('error', new Error('The process that starts commands is gone'));
      return;
    }
    for (const stream of ['stdout', 'stderr'] as const) {
      this.open.delete(stream);
      this[stream]?.finish();
    }
    if (!this.exited) this.end(null);
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.pid === undefined || this.exited) return false;
    try {
      return process.kill(this.pid, signal);
    } catch {
      return false;
    }
  }

  unref(): void {}

  private end(code: number | null): void {
    this.exited = true;
    this.stdin.destroy();
    this.emit('exit', code);
    this.forgetWhenDone();
  }

  private closeStream(stream: OutputStream): void {
    this.open.delete(stream);
    this.forgetWhenDone();
  }

  private forgetWhenDone(): void {
    if (this.exited && this.open.size === 0) this.forget();
  }
}
