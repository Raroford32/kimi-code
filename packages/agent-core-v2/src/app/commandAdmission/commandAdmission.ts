import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';

export interface CommandRequest {
  readonly command: string;
  /** The command only reads files, so it needs little memory. */
  readonly readOnly: boolean;
  /** Nobody waits for the command to end, so it may run for long. */
  readonly background: boolean;
  /** The user typed the command, so it starts at once. */
  readonly fromUser: boolean;
  readonly signal: AbortSignal;
  /** Called once if the command has to wait for more than a moment. */
  readonly onWait: () => void;
}

export interface OutOfMemoryKill {
  /** What the command took when it was last looked at. */
  readonly usedBytes: number | undefined;
  /** No other command that takes notable memory was running, so running it again is not likely to help. */
  readonly alone: boolean;
}

export interface AdmittedCommand {
  /** The CPUs for the command. Undefined for all of this machine. */
  readonly cpus: readonly number[] | undefined;
  started(pid: number): void;
  movedToBackground(): void;
  /** Takes the exit code, or null when somebody stopped the command. Tells whether the kernel killed it for lack of memory. */
  ended(exitCode: number | null): OutOfMemoryKill | undefined;
}

/**
 * Lets every command of an agent start at once, on all CPUs of this machine. Only when the user wants some memory to stay
 * free does it decide when a command starts and on which CPUs it runs, so that the commands do not run out of memory
 * together. However busy the CPUs are, no command waits for one: the system shares them, and this process comes first.
 */
export interface ICommandAdmissionService {
  readonly _serviceBrand: undefined;

  /** Resolves as soon as the command may start, and rejects as soon as its signal aborts. */
  admit(request: CommandRequest): Promise<AdmittedCommand>;
}

export const ICommandAdmissionService: ServiceIdentifier<ICommandAdmissionService> =
  createDecorator<ICommandAdmissionService>('commandAdmissionService');
