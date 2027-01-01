import type { Readable, Writable } from 'node:stream';

import { registerErrorDomain, type ErrorDomain } from '#/_base/errors/codes';
import { Error2, type Error2Options } from '#/_base/errors/errors';
import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { ProcessTree } from '#/os/interface/processTree';

export interface HostProcessOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly shell?: boolean | string;
  readonly detached?: boolean;
  readonly windowsHide?: boolean;
  readonly mergeStderr?: boolean;
  readonly timeout?: number;
  readonly outputFile?: string;
  /** Started by an agent's tool call: it may give way to this process for CPU time and memory. */
  readonly agentCommand?: boolean;
  /** The CPUs for a command of an agent, out of `agentCommandCpus`. All of this machine when left out. */
  readonly cpus?: readonly number[];
  /** Exchanges messages with this process for as long as it runs, so it is always a direct child. */
  readonly longLived?: boolean;
}

export interface IHostProcess {
  readonly _serviceBrand: undefined;

  readonly pid: number;
  readonly exitCode: number | null;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly outputFile?: string;
  /** What another process on this machine needs to end this one and everything it started. */
  readonly processTree?: ProcessTree;
  wait(): Promise<number>;
  kill(signal?: NodeJS.Signals): Promise<void>;
  forceKillSync?(): void;
  isProcessGroupAlive?(): boolean;
  /**
   * Signals the processes this one left in its group after exiting; `0` only checks for them.
   * Returns false once none are left.
   */
  signalLeftovers?(signal: NodeJS.Signals | 0): boolean;
  /** Stops the running process from keeping this one alive. */
  unref?(): void;
  dispose(): void | Promise<void>;
}

export interface IHostProcessService {
  readonly _serviceBrand: undefined;

  /** The CPUs to divide among commands of agents. Those that share a cache are neighbours. Undefined when this service does not place commands. */
  readonly agentCommandCpus?: readonly number[];

  /** Lets running processes with all their threads use these CPUs instead. Leaves out those that have ended. */
  moveProcesses?(pids: readonly number[], cpus: readonly number[]): Promise<void>;

  spawn(
    command: string,
    args?: readonly string[],
    options?: HostProcessOptions,
  ): Promise<IHostProcess>;
}

export const IHostProcessService: ServiceIdentifier<IHostProcessService> =
  createDecorator<IHostProcessService>('hostProcessService');

export const OsProcessErrors = {
  codes: {
    OS_PROCESS_SPAWN_FAILED: 'os.process.spawn_failed',
    OS_PROCESS_KILL_FAILED: 'os.process.kill_failed',
    SHELL_GIT_BASH_NOT_FOUND: 'shell.git_bash_not_found',
  },
  info: {
    'os.process.spawn_failed': {
      title: 'Failed to spawn process',
      retryable: false,
      public: true,
      action: 'Check that the command exists and is executable.',
    },
    'os.process.kill_failed': {
      title: 'Failed to kill process',
      retryable: false,
      public: true,
    },
    'shell.git_bash_not_found': {
      title: 'Git Bash not found',
      retryable: false,
      public: true,
      action: 'Install Git for Windows so shell commands can run under Git Bash.',
    },
  },
} as const satisfies ErrorDomain;

registerErrorDomain(OsProcessErrors);

export const HostProcessErrorCode = {
  SpawnFailed: OsProcessErrors.codes.OS_PROCESS_SPAWN_FAILED,
  KillFailed: OsProcessErrors.codes.OS_PROCESS_KILL_FAILED,
  ShellGitBashNotFound: OsProcessErrors.codes.SHELL_GIT_BASH_NOT_FOUND,
} as const;

export type HostProcessErrorCode = (typeof HostProcessErrorCode)[keyof typeof HostProcessErrorCode];

export class HostProcessError extends Error2 {
  constructor(code: HostProcessErrorCode, message: string, options?: Error2Options) {
    super(code, message, options);
    this.name = 'HostProcessError';
  }
}
