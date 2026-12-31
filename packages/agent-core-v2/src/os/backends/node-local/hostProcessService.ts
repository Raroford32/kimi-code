import { randomUUID } from 'node:crypto';
import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import { mkdir, open, stat } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { Readable, type Writable } from 'node:stream';

import spawn from 'cross-spawn';

import { BufferedReadable } from '#/_base/execEnv/bufferedReadable';
import { type CpuLayout, cpuList, readCpuLayout } from '#/_base/utils/cpuLayout';
import {
  killProcessTree,
  killProcessTreeSync,
  SHELL_ID_ENV,
  signalLeftoverGroup,
} from '#/os/backends/node-local/processTree';
import type { ProcessTree, WindowsShell } from '#/os/interface/processTree';
import { NotStartedError, type StartedProcess } from '#/os/backends/node-local/forwardedProcess';
import type { ProcessStarter } from '#/os/backends/node-local/processStarter';

import {
  HostProcessError,
  HostProcessErrorCode,
  IHostProcessService,
  type HostProcessOptions,
  type IHostProcess,
} from '#/os/interface/hostProcess';

const isWindows: boolean = process.platform === 'win32';
const WINDOWS_BINARY_EXTENSION = /\.(?:com|exe)$/i;
const WINDOWS_POSIX_SHELL = /(?:^|[\\/])(?:ba)?sh(?:\.exe)?$/i;

function usesCrossSpawn(command: string, options: HostProcessOptions): boolean {
  if (!isWindows || options.shell !== undefined) return false;
  return !(isAbsolute(command) && WINDOWS_BINARY_EXTENSION.test(command));
}

function buildSpawnOptions(options: HostProcessOptions, outputFd?: number): SpawnOptions {
  const detached = options.detached ?? !isWindows;
  const spawnOptions: SpawnOptions = {
    cwd: options.cwd,
    env: options.env === undefined ? undefined : buildEnv(options.env),
    stdio: outputFd !== undefined ? ['pipe', outputFd, outputFd] : ['pipe', 'pipe', 'pipe'],
    detached,
    windowsHide: options.windowsHide ?? true,
    timeout: options.timeout,
  };

  if (options.shell !== undefined) {
    spawnOptions.shell = options.shell;
  }

  return spawnOptions;
}

function buildEnv(overrides: Record<string, string>): Record<string, string> {
  return { ...(process.env as Record<string, string>), ...overrides };
}

function waitForSpawn(
  child: StartedProcess,
  mergeStderr: boolean,
  shell: WindowsShell | undefined,
  outputFile?: string,
): Promise<IHostProcess> {
  return new Promise((resolve, reject) => {
    const streams = [child.stdin, child.stdout, child.stderr].filter(
      (stream): stream is Readable | Writable => stream !== null,
    );
    let streamError: Error | undefined;
    const onStreamError = (error: Error): void => {
      streamError ??= error;
    };
    const releaseStreams = streams.map((stream) => {
      const onClose = (): void => {
        stream.off('error', onStreamError);
      };
      stream.on('error', onStreamError);
      stream.once('close', onClose);
      return (): void => {
        stream.off('error', onStreamError);
        stream.off('close', onClose);
      };
    });
    const onSpawn = (): void => {
      try {
        if (streamError !== undefined) throw streamError;
        const proc = new HostProcess(child, mergeStderr, outputFile, shell);
        child.off('error', onError);
        for (const release of releaseStreams) release();
        resolve(proc);
      } catch (error) {
        onError(error as Error);
      }
    };
    const onError = (err: Error): void => {
      child.off('spawn', onSpawn);
      child.off('error', onError);
      for (const stream of streams) stream.destroy();
      reject(err);
    };
    child.once('spawn', onSpawn);
    child.once('error', onError);
  });
}

function spawnFailedError(
  command: string,
  args: readonly string[],
  cwd: string | undefined,
  error: unknown,
): HostProcessError {
  const err = error as NodeJS.ErrnoException;
  return new HostProcessError(
    HostProcessErrorCode.SpawnFailed,
    `Failed to spawn "${command}": ${err.message}`,
    {
      details: { command, args: [...args], cwd, errno: err.code },
      cause: error,
    },
  );
}

// Keeps the text on one line, so that the shell counts the lines of a command from its first one.
function quotedOnOneLine(value: string): string {
  // Git Bash on Windows can collapse a doubled backslash before Bash interprets the
  // ANSI-C string. Use the three-digit octal escape so a following digit stays literal.
  const escaped = value.replaceAll('\\', '\\134').replaceAll("'", "\\'").replaceAll('\n', '\\n').replaceAll('\r', '\\r');
  return `$'${escaped}'`;
}

// On Windows a child that inherits a file descriptor gets no hidden console of its own and shares
// the terminal Kimi draws on. So the shell opens the output file itself. `eval` reads the command
// only after that, so the shell's own message about a syntax error reaches the file too.
function redirectedByShell(args: readonly string[], outputFile: string): string[] | undefined {
  const [flag, command, ...rest] = args;
  if (flag !== '-c' || command === undefined) return undefined;
  // Bash maps a leading slash to its own root. Use the same file Node opened in the host.
  const target = quotedOnOneLine(resolve(outputFile).replaceAll('\\', '/'));
  return [flag, `exec >| ${target} 2>&1 || exit; eval -- ${quotedOnOneLine(command)}`, ...rest];
}

class HostProcess implements IHostProcess {
  declare readonly _serviceBrand: undefined;

  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly pid: number;
  readonly outputFile: string | undefined;
  readonly processTree: ProcessTree | undefined;

  private readonly _child: StartedProcess;
  private _exitCode: number | null = null;
  private readonly _exitPromise: Promise<number>;
  private _disposed = false;

  constructor(
    child: StartedProcess,
    mergeStderr: boolean,
    outputFile?: string,
    shell?: WindowsShell,
  ) {
    if (child.stdin === null || (outputFile === undefined && child.stdout === null)) {
      throw new HostProcessError(
        HostProcessErrorCode.SpawnFailed,
        'Process must be created with stdin/stdout pipes.',
      );
    }
    if (outputFile === undefined && !mergeStderr && child.stderr === null) {
      throw new HostProcessError(
        HostProcessErrorCode.SpawnFailed,
        'Process must be created with stderr pipe unless mergeStderr is set.',
      );
    }

    this._child = child;
    this.stdin = child.stdin;
    this.stdout = child.stdout === null ? Readable.from([]) : new BufferedReadable(child.stdout);
    this.stderr = mergeStderr
      ? this.stdout
      : child.stderr === null
        ? Readable.from([])
        : new BufferedReadable(child.stderr);
    this.pid = child.pid ?? -1;
    this.outputFile = outputFile;
    this.processTree = this.pid <= 0
      ? undefined
      : { pid: this.pid, parentPid: process.pid, startedAtMs: Date.now() - 1_000, ...(shell === undefined ? {} : { shell }) };

    this._exitPromise = new Promise<number>((resolve, reject) => {
      child.on('exit', (code: number | null) => {
        this._exitCode = code ?? -1;
        resolve(this._exitCode);
      });
      child.on('error', (error: Error) => {
        reject(error);
      });
    });
  }

  get exitCode(): number | null {
    return this._exitCode;
  }

  async wait(): Promise<number> {
    return this._exitPromise;
  }

  async kill(signal?: NodeJS.Signals): Promise<void> {
    if (this.pid <= 0) {
      return;
    }

    if (isWindows) {
      if (this._exitCode === null && this.processTree !== undefined) await killProcessTree(this.processTree);
      return;
    }

    try {
      process.kill(-this.pid, signal ?? 'SIGTERM');
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === 'ESRCH') return;
      if (err.code === 'EPERM') {
        try {
          this._child.kill(signal ?? 'SIGTERM');
        } catch {
        }
        return;
      }
      throw new HostProcessError(
        HostProcessErrorCode.KillFailed,
        `Failed to kill process ${this.pid}: ${err.message}`,
        {
          details: { pid: this.pid, signal: signal ?? 'SIGTERM', errno: err.code },
          cause: error,
        },
      );
    }
  }

  forceKillSync(): void {
    if (this.processTree === undefined || this._exitCode !== null) return;
    killProcessTreeSync(this.processTree);
  }

  isProcessGroupAlive(): boolean {
    if (this.pid <= 0) return false;
    if (isWindows) return this._exitCode === null;
    try {
      process.kill(-this.pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  }

  signalLeftovers(signal: NodeJS.Signals | 0): boolean {
    if (isWindows || this.pid <= 0 || this._exitCode === null) return false;
    return signalLeftoverGroup(this.pid, signal);
  }

  unref(): void {
    this._child.unref();
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this.stdin.destroy();
    this.stdout.destroy();
    if (this.stderr !== this.stdout) {
      this.stderr.destroy();
    }
  }
}

export interface HostProcessServiceOptions {
  /** Starts commands without blocking this process. */
  readonly starter?: Pick<ProcessStarter, 'start'>;
  /** Whether agent commands give way to this process for CPU time and memory, and leave some CPUs to it on large machines. */
  readonly yieldingAgentCommands?: boolean;
}

// Applied before the command runs, so that everything it starts inherits it. The command also runs where one of these does not work.
function yieldToHost(cpus: readonly number[] | undefined): string {
  return [
    '{ echo 1000 >/proc/self/oom_score_adj; } 2>/dev/null',
    ...(cpus === undefined ? [] : [`taskset -pc ${cpuList(cpus)} $$ >/dev/null 2>&1`]),
    'command -v nice >/dev/null 2>&1 && exec nice -n 19 "$@"',
    'exec "$@"',
  ].join('; ');
}

const MOVE_TO_CPUS = 'cpus=$1; shift; for pid do taskset -apc "$cpus" "$pid"; done >/dev/null 2>&1';

export class HostProcessService implements IHostProcessService {
  declare readonly _serviceBrand: undefined;

  private readLayout: { readonly result: CpuLayout | undefined } | undefined;

  constructor(private readonly hostOptions: HostProcessServiceOptions = {}) {}

  get agentCommandCpus(): readonly number[] | undefined {
    return this.cpuLayout?.commandCpus;
  }

  async moveProcesses(pids: readonly number[], cpus: readonly number[]): Promise<void> {
    const proc = await this.spawn('/bin/sh', ['-c', MOVE_TO_CPUS, 'sh', cpuList(cpus), ...pids.map(String)]);
    proc.stdin.end();
    proc.stdout.resume();
    proc.stderr.resume();
    await proc.wait();
    await proc.dispose();
  }

  private get cpuLayout(): CpuLayout | undefined {
    if (this.hostOptions.yieldingAgentCommands !== true) return undefined;
    this.readLayout ??= { result: readCpuLayout() };
    return this.readLayout.result;
  }

  /** Undefined when this process has to start the command itself, right away or because the helper is gone. */
  private startInHelper(
    command: string,
    args: readonly string[],
    options: HostProcessOptions,
    yielding: boolean,
  ): Promise<IHostProcess | undefined> | undefined {
    if (options.longLived === true) return undefined;
    const child = this.hostOptions.starter?.start({
      command,
      args,
      options: {
        cwd: options.cwd,
        env: buildEnv(options.env ?? {}),
        shell: options.shell,
        detached: options.detached ?? true,
        timeout: options.timeout,
      },
      outputFile: options.outputFile,
      agentCommand: options.agentCommand ?? false,
      yielding,
    });
    if (child === undefined) return undefined;
    return waitForSpawn(child, options.mergeStderr ?? false, undefined, options.outputFile).catch((error: unknown) => {
      if (error instanceof NotStartedError) return undefined;
      throw error;
    });
  }

  async spawn(
    command: string,
    args: readonly string[] = [],
    options: HostProcessOptions = {},
  ): Promise<IHostProcess> {
    if (options.cwd !== undefined) {
      const cwdStat = await stat(options.cwd).catch(() => undefined);
      if (cwdStat === undefined || !cwdStat.isDirectory()) {
        throw new HostProcessError(
          HostProcessErrorCode.SpawnFailed,
          `Failed to spawn "${command}": cwd ${options.cwd} does not exist or is not a directory`,
          {
            details: { command, args: [...args], cwd: options.cwd },
          },
        );
      }
    }
    const spawnImpl = usesCrossSpawn(command, options) ? spawn : nodeSpawn;
    const shell = isWindows && WINDOWS_POSIX_SHELL.test(command) ? { path: command, id: randomUUID() } : undefined;
    const spawnOptions = shell === undefined ? options : { ...options, env: { ...options.env, [SHELL_ID_ENV]: shell.id } };
    const yielding = !isWindows && this.hostOptions.yieldingAgentCommands === true && options.agentCommand === true;
    const cpus = options.cpus ?? (this.cpuLayout?.keptFree.length === 0 ? undefined : this.agentCommandCpus);
    const [program, programArgs] = yielding ? ['/bin/sh', ['-c', yieldToHost(cpus), 'sh', command, ...args]] : [command, args];
    let child: StartedProcess;
    try {
      if (options.outputFile === undefined) {
        const helped = this.startInHelper(program, programArgs, options, yielding);
        const proc = helped === undefined ? undefined : await helped;
        if (proc !== undefined) return proc;
        child = spawnImpl(program, [...programArgs], buildSpawnOptions(spawnOptions));
        return await waitForSpawn(child, options.mergeStderr ?? false, shell);
      }
      const directory = dirname(options.outputFile);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const proc = await this.startInHelper(program, programArgs, options, yielding);
      if (proc !== undefined) return proc;
      const redirected = shell === undefined ? undefined : redirectedByShell(args, options.outputFile);
      const fileHandle = await open(options.outputFile, 'w', 0o600);
      if (redirected !== undefined) {
        await fileHandle.close();
        child = spawnImpl(command, redirected, { ...buildSpawnOptions(spawnOptions), stdio: ['pipe', 'ignore', 'ignore'] });
        return await waitForSpawn(child, options.mergeStderr ?? false, shell, options.outputFile);
      }
      let spawned: Promise<IHostProcess>;
      try {
        child = spawnImpl(program, [...programArgs], buildSpawnOptions(spawnOptions, fileHandle.fd));
        spawned = waitForSpawn(child, options.mergeStderr ?? false, shell, options.outputFile);
        void spawned.catch(() => {});
      } finally {
        await fileHandle.close();
      }
      return await spawned;
    } catch (error) {
      throw spawnFailedError(command, args, options.cwd, error);
    }
  }
}
