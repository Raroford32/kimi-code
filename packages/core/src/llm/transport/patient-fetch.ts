import { Dispatcher, getGlobalDispatcher } from 'undici';

export const LLM_HEADERS_TIMEOUT_ENV = 'KIMI_CODE_LLM_HEADERS_TIMEOUT_MS';

const LONGEST_TIMER_MS = 2 ** 31 - 1;

export const LONGEST_SDK_TIMEOUT_MS = LONGEST_TIMER_MS;

type Env = Readonly<Record<string, string | undefined>>;

export function resolveLlmHeadersTimeoutMs(env: Env = process.env): number | undefined {
  const raw = env[LLM_HEADERS_TIMEOUT_ENV];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0 || value > LONGEST_TIMER_MS) {
    throw new Error(
      `${LLM_HEADERS_TIMEOUT_ENV} must be a positive integer no greater than ${LONGEST_TIMER_MS}, got ${JSON.stringify(raw)}.`,
    );
  }
  return value;
}

class PatientDispatcher extends Dispatcher {
  constructor(private readonly headersTimeout: number) {
    super();
  }

  override dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    return getGlobalDispatcher().dispatch({ ...options, headersTimeout: this.headersTimeout, bodyTimeout: 0 }, handler);
  }
}

export function createPatientFetch(env: Env = process.env): typeof fetch {
  const dispatcher = new PatientDispatcher(resolveLlmHeadersTimeoutMs(env) ?? 0);
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    fetch(input, { ...init, dispatcher } as unknown as Parameters<typeof fetch>[1])) as typeof fetch;
}
