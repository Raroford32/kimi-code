import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';

import { TestkitError } from '#/errors';
import { TIMEOUTS } from '#/fixtures/timeouts';
import { waitForEvent } from '#/fixtures/wait';
import type { SwarmMemberProfile } from '#/load/swarm-script';

export interface LoadModelSpec {
  readonly member: SwarmMemberProfile;
  readonly worksOnAtOnce?: number;
  readonly headersSent?: 'at-once' | 'with-first-token';
  readonly strictWindow?: number;
}

export interface LoadModelRateLimit {
  readonly forMs?: number;
  readonly maxStreams?: number;
  readonly status?: number;
}

export interface LoadModelMember {
  readonly item: string;
  readonly pass: number;
  readonly firstRequestAt: number;
  readonly lastEventAt: number;
  readonly requests: number;
  readonly reports: number;
  readonly aborted: number;
  readonly rateLimited: number;
  readonly repeated: number;
  readonly sentAgain: number;
  readonly contextBytes: number;
}

export interface LoadModelStats {
  readonly at: number;
  readonly requests: number;
  readonly mainRequests: number;
  readonly otherRequests: number;
  readonly requestBytes: number;
  readonly largestRequest: number;
  readonly deltas: number;
  readonly activeStreams: number;
  readonly working: number;
  readonly peakStreams: number;
  readonly outputLimits: Readonly<Record<string, number>>;
  readonly refusedLimits: number;
  readonly longestWaitMs: number;
  readonly mainResults: readonly string[];
  readonly memberRequests: readonly (readonly [at: number, bytes: number])[];
  readonly loopDelayMs: { readonly p50: number; readonly p99: number; readonly max: number };
  readonly cpuMs: number;
  readonly members: readonly LoadModelMember[];
}

export type LoadModelCommand =
  | { readonly id: number; readonly type: 'stats' }
  | { readonly id: number; readonly type: 'rate-limit'; readonly limit?: LoadModelRateLimit }
  | { readonly id: number; readonly type: 'outage'; readonly forMs: number };

export type LoadModelReply =
  | { readonly id: 0; readonly origin: string }
  | { readonly id: number; readonly result: LoadModelStats | null };

type CommandInput = LoadModelCommand extends infer Command ? (Command extends LoadModelCommand ? Omit<Command, 'id'> : never) : never;

const ENTRY = join(import.meta.dirname, 'model-process.ts');

export class LoadModel {
  readonly origin: string;
  readonly pid: number;
  private readonly child: ChildProcess;
  private commands = 0;

  private constructor(child: ChildProcess, origin: string) {
    this.child = child;
    this.origin = origin;
    this.pid = child.pid!;
  }

  static async start(spec: LoadModelSpec): Promise<LoadModel> {
    const child = fork(ENTRY, [JSON.stringify(spec)], { execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    const ready = await replyOf(child, 0, 'the load model to listen');
    if (!('origin' in ready)) throw new TestkitError('The load model answered a command before it listened');
    return new LoadModel(child, ready.origin);
  }

  get baseUrl(): string {
    return `${this.origin}/v1`;
  }

  async stats(): Promise<LoadModelStats> {
    const reply = await this.command({ type: 'stats' });
    if (reply === null) throw new TestkitError('The load model returned no stats');
    return reply;
  }

  async rateLimit(limit?: LoadModelRateLimit): Promise<void> {
    await this.command({ type: 'rate-limit', limit });
  }

  async outage(forMs: number): Promise<void> {
    await this.command({ type: 'outage', forMs });
  }

  private get exited(): boolean {
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }

  async close(): Promise<void> {
    if (this.exited) return;
    const exited = once(this.child, 'exit');
    this.child.disconnect();
    await exited;
  }

  private async command(input: CommandInput): Promise<LoadModelStats | null> {
    if (this.exited || !this.child.connected) throw new TestkitError(`The load model is gone and cannot answer ${input.type}`);
    const id = (this.commands += 1);
    const reply = replyOf(this.child, id, `the load model to answer ${input.type}`);
    this.child.send({ ...input, id }, () => undefined);
    const answer = await reply;
    return 'result' in answer ? answer.result : null;
  }
}

function replyOf(child: ChildProcess, id: number, description: string): Promise<LoadModelReply> {
  return waitForEvent<LoadModelReply>(
    (settle, fail) => {
      const onMessage = (reply: LoadModelReply): void => {
        if (reply.id === id) settle(reply);
      };
      const onExit = (code: number | null): void => fail(new TestkitError(`The load model exited with ${code} while the test waited for ${description}`));
      child.on('message', onMessage);
      child.once('exit', onExit);
      return () => {
        child.off('message', onMessage);
        child.off('exit', onExit);
      };
    },
    { timeoutMs: TIMEOUTS.server, describe: () => description },
  );
}
