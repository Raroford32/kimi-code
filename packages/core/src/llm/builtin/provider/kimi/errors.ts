import { headersToRecord, parseRetryAfterMs } from '#/llm/protocol/kit/http';
import type { LlmRemoteErrorMessage } from '#/llm/response';

const KIMI_QUOTA_EXHAUSTED_ERROR_CODES = new Set(['exceeded_current_quota_error']);
const KIMI_USAGE_LIMIT_MESSAGE = /^you(?:['’]ve| have) reached (?:your|the|kimi) (?:\(?[\w-]+\)? )*usage limit\b/i;
const KIMI_CONCURRENCY_LIMIT_MESSAGE = /\bconcurrent request limit\b/i;
const KIMI_OVERLOADED_MESSAGE = /\b(?:overloaded|queue timeout|service concurrency exceeded)\b/i;
const KIMI_CONTEXT_LIMIT_MESSAGE = /^(?:401 )?\S+ supports only \d+[km] context\.?\s*$/i;

function readStringProp(value: object, key: string): string | undefined {
  const raw = (value as Record<string, unknown>)[key];
  return typeof raw === 'string' ? raw : undefined;
}

function readErrorObjectProp(value: object): object | undefined {
  const raw = (value as Record<string, unknown>)['error'];
  return typeof raw === 'object' && raw !== null ? raw : undefined;
}

function collectErrorCodes(error: object): string[] {
  const codes: string[] = [];
  let current: object | undefined = error;
  for (let depth = 0; current !== undefined && depth < 3; depth += 1) {
    const code = readStringProp(current, 'code');
    if (code !== undefined) codes.push(code);
    const type = readStringProp(current, 'type');
    if (type !== undefined) codes.push(type);
    current = readErrorObjectProp(current);
  }
  return codes;
}

export function classifyKimiQuotaError(error: unknown): LlmRemoteErrorMessage | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const status = (error as Record<string, unknown>)['status'];
  if (status !== 429 && status !== 403 && status !== undefined) return undefined;

  const nestedError = readErrorObjectProp(error);
  const nestedMessage = nestedError === undefined ? undefined : readStringProp(nestedError, 'message');
  const anthropicError = nestedError === undefined ? undefined : readErrorObjectProp(nestedError);
  const message =
    nestedMessage ??
    (anthropicError === undefined ? '' : (readStringProp(anthropicError, 'message') ?? ''));
  const exhausted =
    collectErrorCodes(error).some((code) => KIMI_QUOTA_EXHAUSTED_ERROR_CODES.has(code)) ||
    (status === 403 && KIMI_USAGE_LIMIT_MESSAGE.test(message));
  if (!exhausted) return undefined;

  const requestId = readStringProp(error, 'requestID') ?? null;
  const headers = (error as Record<string, unknown>)['headers'];
  return {
    kind: 'quota_exhausted',
    message,
    statusCode: status,
    requestId,
    retryAfterMs: parseRetryAfterMs(headers),
    headers: headersToRecord(headers),
    retryable: false,
  };
}

export function withKimiContextLimit(error: LlmRemoteErrorMessage): LlmRemoteErrorMessage {
  return error.kind === 'auth' && error.statusCode === 401 && KIMI_CONTEXT_LIMIT_MESSAGE.test(error.message)
    ? { ...error, kind: 'context_overflow' }
    : error;
}

/** Kimi Code answers too many requests at once with 403, and reports a busy service as a rate limit of the user. */
export function withKimiRefusals(error: LlmRemoteErrorMessage): LlmRemoteErrorMessage {
  if (error.kind === 'auth' && error.statusCode === 403 && KIMI_CONCURRENCY_LIMIT_MESSAGE.test(error.message)) {
    return { ...error, kind: 'rate_limit', retryable: true };
  }
  if (error.kind === 'rate_limit' && KIMI_OVERLOADED_MESSAGE.test(error.message)) {
    return { ...error, kind: 'overloaded' };
  }
  return error;
}
