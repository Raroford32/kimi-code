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
  /** Called once if the command has to wait. */
  readonly onWait: () => void;
}

export interface OutOfMemoryKill {
  /** What the command took when it was last looked at. */
  readonly usedBytes: number | undefined;
  /** No other command was running, so running it again is not likely to help. */
  readonly alone: boolean;
}

export interface AdmittedCommand {
  started(pid: number): void;
  movedToBackground(): void;
  /** Takes the exit code, or null when somebody stopped the command. Tells whether the kernel killed it for lack of memory. */
  ended(exitCode: number | null): OutOfMemoryKill | undefined;
}

/** Decides when a command of an agent starts, so that the commands on this machine do not run out of memory together or leave this process without CPU time. */
export interface ICommandAdmissionService {
  readonly _serviceBrand: undefined;

  /** Resolves as soon as there is room for the command, and rejects as soon as its signal aborts. */
  admit(request: CommandRequest): Promise<AdmittedCommand>;
}

export const ICommandAdmissionService: ServiceIdentifier<ICommandAdmissionService> =
  createDecorator<ICommandAdmissionService>('commandAdmissionService');
