import { estimateRequestInputTokens } from '#/llm/context-usage';
import type { SettledAssistantMessage, ToolDescription } from '#/llm/message';
import { isAbortError, toLlmErrorMessage } from '#/llm/protocol/errors';
import type { LlmRequest } from '#/llm/request';
import type {
  FinishInfo,
  LlmErrorMessage,
  LlmOutcome,
  LlmRunEvent,
  LlmRunRequested,
  LlmRunStarted,
} from '#/llm/response';
import { onAbort } from '#/utils/abort';
import { sha256Hex } from '#/utils/hash';
import { log } from '#/utils/log';

import type { LlmAdmission, LlmAdmissionTicket } from './admission';
import {
  createRecoveryLedger,
  createRecoveryMemory,
  proposeFirst,
  type LlmRecovery,
  type LlmRecoveryMemory,
  type LlmRecoveryRecord,
} from './recovery';
import type { LlmResolver } from './resolver';
import {
  readRetryAfterMs,
  resolveMaxAttempts,
  retryBackoffDelay,
  shouldRetry,
  type LlmRetryable,
  type LlmRetryOptions,
} from './retry';
import { runAttempt } from './settle';

export type LlmPolicyList<T> = readonly T[] | (() => readonly T[]);

export interface LlmValidateContext {
  readonly message: SettledAssistantMessage;
  readonly finish: FinishInfo | undefined;
  readonly request: LlmRequest;
}

export type LlmResponseValidator = (ctx: LlmValidateContext) => LlmErrorMessage | undefined;

export interface LlmPolicy {
  readonly resolvers?: LlmPolicyList<LlmResolver>;
  readonly recoveries?: LlmPolicyList<LlmRecovery>;
  readonly retryables?: LlmPolicyList<LlmRetryable>;
  readonly retry?: LlmRetryOptions;
  readonly validate?: LlmResponseValidator;
  readonly admission?: LlmAdmission;
}

export interface LlmRunControl {
  readonly signal: AbortSignal;
  readonly onAttempt?: (
    request: LlmRequest,
    context: { readonly appliedRecoveries: readonly LlmRecoveryRecord[] },
  ) => void;
  readonly onEvent?: (event: LlmRunEvent) => void;
}

function mergePolicyLists<T>(
  base: LlmPolicyList<T> | undefined,
  extra: LlmPolicyList<T> | undefined,
): LlmPolicyList<T> | undefined {
  if (base === undefined) return extra;
  if (extra === undefined) return base;
  return () => [...listOf(base), ...listOf(extra)];
}

export function mergeLlmPolicies(base: LlmPolicy | undefined, extra: LlmPolicy | undefined): LlmPolicy | undefined {
  if (base === undefined) return extra;
  if (extra === undefined) return base;
  const retry = base.retry === undefined
    ? extra.retry
    : extra.retry === undefined
      ? base.retry
      : { ...base.retry, ...extra.retry };
  const validate = mergeValidators(base.validate, extra.validate);
  const admission = extra.admission ?? base.admission;
  return {
    resolvers: mergePolicyLists(base.resolvers, extra.resolvers),
    recoveries: mergePolicyLists(base.recoveries, extra.recoveries),
    retryables: mergePolicyLists(base.retryables, extra.retryables),
    ...(retry === undefined ? {} : { retry }),
    ...(validate === undefined ? {} : { validate }),
    ...(admission === undefined ? {} : { admission }),
  };
}

function mergeValidators(
  base: LlmResponseValidator | undefined,
  extra: LlmResponseValidator | undefined,
): LlmResponseValidator | undefined {
  if (base === undefined) return extra;
  if (extra === undefined) return base;
  return (ctx) => base(ctx) ?? extra(ctx);
}

function rejectionOf(
  request: LlmRequest,
  result: LlmOutcome,
  validate: LlmResponseValidator | undefined,
): Extract<LlmOutcome, { type: 'failed' }> | undefined {
  if (result.type !== 'done' || validate === undefined) return undefined;
  const error = validate({ message: result.message, finish: result.finish, request });
  if (error === undefined) return undefined;
  return { ...result, type: 'failed', error };
}

export interface LlmRequesterExecution {
  readonly recoveries: LlmRecoveryMemory;
}

export function createLlmRequesterExecution(): LlmRequesterExecution {
  return { recoveries: createRecoveryMemory() };
}

function listOf<T>(value: LlmPolicyList<T> | undefined): readonly T[] {
  if (value === undefined) return [];
  return typeof value === 'function' ? value() : value;
}

function delay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    const abortListener = onAbort(signal, finish);
    function finish(): void {
      clearTimeout(timer);
      abortListener[Symbol.dispose]();
      resolve(!signal.aborted);
    }
  });
}

function failedAttemptOf(result: Extract<LlmOutcome, { type: 'failed' }>) {
  return {
    error: result.error,
    usage: result.usage,
    requestId: result.requestId,
  };
}

function abortedOf(
  result: Extract<LlmOutcome, { type: 'failed' }>,
  reason: unknown,
): LlmOutcome {
  return {
    type: 'aborted',
    message: result.message ?? null,
    reason,
    usage: result.usage,
    headers: result.headers,
    finish: result.finish,
    messageId: result.messageId,
    requestId: result.requestId,
    timing: result.timing,
  };
}

const toolSignature = ({ name, description, parameters }: ToolDescription) => ({
  name,
  description,
  parameters,
});

const KEPT_HASHES = 32;
const keptHashes = new Map<string, string>();

// An agent sends the same system prompt and tools with every request, and so do all subagents of a swarm.
function hashOf(text: string): string {
  const kept = keptHashes.get(text);
  if (kept !== undefined) return kept;
  const hash = sha256Hex(new TextEncoder().encode(text));
  const [oldest] = keptHashes.keys();
  if (keptHashes.size === KEPT_HASHES && oldest !== undefined) keptHashes.delete(oldest);
  keptHashes.set(text, hash);
  return hash;
}

export function llmStartedEvent(request: LlmRequest): LlmRunStarted {
  const { model, profile, content } = request;
  const systemPromptHash = profile?.systemPrompt === undefined ? undefined : hashOf(profile.systemPrompt);
  const toolsHash =
    profile?.tools === undefined ? undefined : hashOf(JSON.stringify(profile.tools.map(toolSignature)));
  return {
    type: 'llm.started',
    provider: model.spec.provider,
    model: model.spec.name,
    thinkingEffort: model.thinking?.effort,
    thinkingKeep: model.thinking?.keep,
    temperature: model.sampling?.temperature,
    topP: model.sampling?.topP,
    maxOutputTokens: model.maxOutputTokens,
    systemPromptHash,
    toolsHash,
    messageCount: content.messages.length,
  };
}

export function llmRequestedEvent(request: LlmRequest, attempt: number): LlmRunRequested {
  const summary = llmStartedEvent(request);
  return {
    ...summary,
    type: 'llm.requested',
    systemPromptHash: summary.systemPromptHash ?? hashOf(''),
    toolsHash: summary.toolsHash ?? hashOf('[]'),
    attempt,
  };
}

export async function runLlmRequest(
  request: LlmRequest,
  control: LlmRunControl,
  execution: LlmRequesterExecution = createLlmRequesterExecution(),
): Promise<LlmOutcome> {
  let outcome: LlmOutcome;
  try {
    const started: LlmRunEvent = llmStartedEvent(request);
    log.info({ ...started }, 'llm event');
    control.onEvent?.(started);
    outcome = await runAttempts(request, control, execution.recoveries);
  } catch (error) {
    if (control.signal.aborted || isAbortError(error)) {
      outcome = { type: 'aborted', message: null, usage: undefined };
    } else {
      const llmError = toLlmErrorMessage(error);
      log.error(
        {
          kind: llmError.kind,
          message: llmError.message,
          provider: request.model.spec.provider,
          model: request.model.spec.name,
        },
        'llm request threw before completion',
      );
      outcome = {
        type: 'failed',
        error: llmError,
        rawError: error,
        diagnostics: request.protocol.base.diagnoseError?.({ error: llmError, rawError: error }),
      };
    }
  }
  const ended: LlmRunEvent = { type: 'llm.ended', outcome };
  log.info({ ...ended }, 'llm event');
  control.onEvent?.(ended);
  return outcome;
}

/**
 * Drives the attempts of one LLM request.
 *
 * For each attempt, applies recovery and resolvers, waits for admission,
 * calls runAttempt, emits request/retry events, and enforces retry delays,
 * attempt limits, and cancellation.
 *
 * Invariants:
 * - Each attempt settles through an independent accumulator.
 * - Retry partial assistant messages never enter conversation history; only the final outcome can.
 * - Failed-attempt usage never contributes to a successful outcome or session usage.
 * - Retries use Retry-After when provided, otherwise exponential backoff.
 * - Cancellation prevents further attempts, including while waiting for admission or a retry delay.
 * - An attempt that entered the line for admission leaves it again, whatever happens.
 * - Final failures may salvage usable assistant text without tool calls.
 *
 * State:
 * buildAttempt(N) -> apply recovery/resolvers -> wait for admission -> settle
 *   done/aborted       -> return outcome
 *   done + rejected    -> failed with the validator's error; only recoveries may retry it
 *   failed + recovery  -> record recovery -> emit retry -> wait delayMs -> buildAttempt(1)
 *   failed + retryable -> emit retry -> wait -> buildAttempt(N + 1)
 *   failed + terminal  -> return failed
 *   abort at any point -> return aborted
 */
async function runAttempts(
  request: LlmRequest,
  control: LlmRunControl,
  recoveries: LlmRecoveryMemory,
): Promise<LlmOutcome> {
  const { signal, onEvent } = control;
  const policy = request.policy ?? {};
  const ledger = createRecoveryLedger(recoveries.read(request));
  let attempt = 1;
  const maxAttempts = resolveMaxAttempts(policy.retry);
  const ticket = policy.admission?.admit(request);
  while (!signal.aborted) {
    const recoveredRequest = ledger.apply(request);
    let resolvedRequest = recoveredRequest;
    let recoveryRequest = recoveredRequest;
    for (const resolver of listOf(policy.resolvers)) {
      resolvedRequest = await resolver.resolve(resolvedRequest, {
        signal,
        appliedRecoveries: ledger.applied,
        report: (notice) => {
          const event: LlmRunEvent = {
            type: 'llm.notice',
            notice: { ...notice, source: resolver.id },
          };
          log.info({ ...event }, 'llm event');
          onEvent?.(event);
        },
      });
      if (resolver.recoveryRequest === 'resolved') recoveryRequest = resolvedRequest;
      if (signal.aborted) {
        return { type: 'aborted', message: null, usage: undefined };
      }
    }

    if (resolvedRequest.content.usedTokens === undefined) {
      resolvedRequest = {
        ...resolvedRequest,
        content: {
          ...resolvedRequest.content,
          usedTokens: estimateRequestInputTokens(resolvedRequest),
        },
      };
    }

    let settled: LlmOutcome | undefined;
    let left: ReturnType<LlmAdmissionTicket['left']> = 'attempt_counts';
    try {
      const waiting = ticket?.enter(signal);
      if (waiting !== undefined) {
        const queued: LlmRunEvent = { type: 'llm.queued' };
        log.info({ ...queued }, 'llm event');
        onEvent?.(queued);
        const wait = await waiting;
        if (signal.aborted) return { type: 'aborted', message: null, usage: undefined };
        if (wait.type === 'pointless' && policy.retry?.infiniteRetry !== true) return { type: 'failed', error: wait.refusal };
      }
      control.onAttempt?.(resolvedRequest, { appliedRecoveries: ledger.applied });
      const requested: LlmRunEvent = llmRequestedEvent(resolvedRequest, attempt);
      log.info({ ...requested }, 'llm event');
      onEvent?.(requested);
      log.debug(
        {
          attempt,
          maxAttempts,
          provider: resolvedRequest.model.spec.provider,
          model: resolvedRequest.model.spec.name,
          recoveries: ledger.applied.length,
        },
        'llm attempt',
      );
      settled = await runAttempt(resolvedRequest, {
        signal,
        onEvent: (event) => {
          if (event.type === 'llm.delta.response_header' || event.type === 'llm.delta.part') ticket?.answered();
          onEvent?.(event);
        },
      });
    } finally {
      left = ticket?.left(settled?.type === 'failed' ? settled.error : undefined) ?? left;
    }
    if (left === 'line_up_again') continue;
    const rejection = rejectionOf(resolvedRequest, settled, policy.validate);
    const result = rejection ?? settled;
    if (result.type === 'done' || result.type === 'aborted') {
      return result;
    }

    const proposal = await proposeFirst(listOf(policy.recoveries), {
      error: result.error,
      request: recoveryRequest,
      resolvedRequest,
      appliedRecoveries: ledger.applied,
      endpoint: recoveryRequest.endpoint,
      rawError: result.rawError,
      signal,
    });
    if (proposal !== undefined) {
      proposal.beforeNextAttempt?.();
      ledger.record(proposal);
      recoveries.record(request, proposal);
      attempt = 1;
      const retry: LlmRunEvent = {
        type: 'llm.retry',
        reason: 'recovery',
        strategy: proposal.strategy,
        action: proposal.action,
        ...failedAttemptOf(result),
      };
      log.info({ ...retry }, 'llm event');
      onEvent?.(retry);
      if (proposal.delayMs !== undefined && !(await delay(proposal.delayMs, signal))) {
        return abortedOf(result, signal.reason);
      }
      continue;
    }

    if (rejection === undefined && shouldRetry(policy.retry, attempt, result.error, listOf(policy.retryables))) {
      const delayMs = readRetryAfterMs(result.error) ?? retryBackoffDelay(attempt - 1);
      const retry: LlmRunEvent = {
        type: 'llm.retry',
        reason: 'backoff',
        failedAttempt: attempt,
        nextAttempt: attempt + 1,
        maxAttempts,
        delayMs,
        ...failedAttemptOf(result),
      };
      log.info({ ...retry }, 'llm event');
      onEvent?.(retry);
      if (!(await delay(delayMs, signal))) {
        return abortedOf(result, signal.reason);
      }
      attempt += 1;
      continue;
    }

    log.error(
      {
        kind: result.error.kind,
        message: result.error.message,
        provider: resolvedRequest.model.spec.provider,
        model: resolvedRequest.model.spec.name,
        attempts: attempt,
        recoveries: ledger.applied.length,
        requestId: result.requestId ?? null,
      },
      'llm request failed',
    );
    return result;
  }

  return { type: 'aborted', message: null, usage: undefined };
}
