export type OutputStream = 'stdout' | 'stderr';

export interface StartOptions {
  readonly cwd?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly shell?: boolean | string;
  readonly detached: boolean;
  readonly timeout?: number;
}

export interface StartInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: StartOptions;
  readonly outputFile?: string;
  /** Started by an agent's tool call: it ends with the process that asked for it. */
  readonly agentCommand: boolean;
  /** Gives way to other processes for CPU time. */
  readonly yielding: boolean;
}

export type StarterRequest =
  | ({ readonly type: 'start'; readonly id: number } & StartInput)
  | { readonly type: 'input'; readonly id: number; readonly chunk: Uint8Array }
  | { readonly type: 'closeInput'; readonly id: number }
  | { readonly type: 'received'; readonly id: number; readonly stream: OutputStream; readonly bytes: number }
  | { readonly type: 'closeOutput'; readonly id: number; readonly stream: OutputStream }
  | { readonly type: 'keepCommands'; readonly keep: boolean }
  | { readonly type: 'ping' };

export type ProcessReply =
  /** Sent before the start is attempted, so a request without it was certainly not carried out. */
  | { readonly type: 'accepted'; readonly id: number }
  | { readonly type: 'started'; readonly id: number; readonly pid: number }
  | { readonly type: 'failed'; readonly id: number; readonly message: string; readonly code?: string }
  | { readonly type: 'output'; readonly id: number; readonly stream: OutputStream; readonly chunk: Uint8Array }
  | { readonly type: 'outputEnd'; readonly id: number; readonly stream: OutputStream }
  | { readonly type: 'exited'; readonly id: number; readonly code: number | null };

export type StarterReply = ProcessReply | { readonly type: 'ready' } | { readonly type: 'pong' };

/** How much output may be on its way before the starter stops reading from the command. */
export const OUTPUT_WINDOW_BYTES = 256 * 1024;
