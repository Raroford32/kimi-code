import type { LlmRequest } from '#/llm/request';
import type { LlmErrorMessage } from '#/llm/response';

export interface LlmAdmission {
  admit(request: LlmRequest): LlmAdmissionTicket;
}

export type LlmAdmissionWait =
  | { readonly type: 'over' }
  | { readonly type: 'pointless'; readonly refusal: LlmErrorMessage };

export interface LlmAdmissionTicket {
  enter(signal: AbortSignal): Promise<LlmAdmissionWait> | undefined;
  answered(): void;
  left(error?: LlmErrorMessage): 'attempt_counts' | 'line_up_again';
}
