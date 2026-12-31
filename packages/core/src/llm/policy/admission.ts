import type { LlmRequest } from '#/llm/request';
import type { LlmErrorMessage } from '#/llm/response';

/** Decides when the attempts of a request are sent, for example because a provider takes only so many at once. */
export interface LlmAdmission {
  admit(request: LlmRequest): LlmAdmissionTicket;
}

/** The place of one request in the line. It keeps its place over all its attempts. */
export interface LlmAdmissionTicket {
  /**
   * Returns nothing when the next attempt may be sent at once. Otherwise resolves when it may, or when the signal aborts.
   * Resolves with an error when more waiting is pointless.
   */
  enter(signal: AbortSignal): Promise<LlmErrorMessage | undefined> | undefined;
  /** The provider has begun to answer the attempt. */
  answered(): void;
  /**
   * The attempt is over, or is not sent after all. Returns true when it only had to find out whether the provider takes
   * more requests and was refused. The request then lines up again as if it had not been sent.
   */
  left(error?: LlmErrorMessage): boolean;
}
