import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { LlmAdmission, LlmAdmissionTicket, LlmAdmissionWait } from '#/llm/policy/admission';
import { mergeLlmPolicies, type LlmPolicy } from '#/llm/policy/policy';
import type { LlmModule, Protocol } from '#/llm/protocol/protocol';
import type { LlmErrorMessage, LlmRemoteErrorMessage, LlmRunEvent } from '#/llm/response';

import { asyncChunks, doneOutcome, failedOutcome, runGenerate, testModule } from './harness';

const REFUSAL: LlmRemoteErrorMessage = {
  kind: 'rate_limit',
  message: 'Too many requests.',
  requestId: null,
  retryAfterMs: null,
  headers: null,
  retryable: true,
};

class NotedLine implements LlmAdmission {
  readonly notes: string[] = [];
  sendsAtOnce = false;
  onLeave: ReturnType<LlmAdmissionTicket['left']> = 'attempt_counts';
  private endWait: ((wait: LlmAdmissionWait) => void) | undefined;

  admit() {
    this.notes.push('ticket');
    return {
      enter: (signal: AbortSignal) => {
        this.notes.push('enters');
        if (this.sendsAtOnce) return undefined;
        return new Promise<LlmAdmissionWait>((resolve) => {
          this.endWait = resolve;
          signal.addEventListener('abort', () => resolve({ type: 'over' }));
        });
      },
      answered: () => {
        if (this.notes.at(-1) !== 'answered') this.notes.push('answered');
      },
      left: (error?: LlmErrorMessage) => {
        this.notes.push(error === undefined ? 'leaves' : `leaves: ${error.message}`);
        return this.onLeave;
      },
    };
  }

  next(wait: LlmAdmissionWait = { type: 'over' }): void {
    this.endWait?.(wait);
  }
}

function providerThatRefusesFirst(refusals: number) {
  const requests = { count: 0 };
  const protocol: Protocol = {
    media: { kinds: {} },
    encode: (module: LlmModule) => module.content.messages,
    client: () => null,
    send: async () => ({ body: [], headers: {} }),
    sendStream: async () => {
      requests.count += 1;
      if (requests.count <= refusals) throw new Error('refused');
      return { body: asyncChunks(['Hello.']), headers: { 'x-request-id': 'one' } };
    },
    decoder: (_module, sink) => ({
      push: (text: string) => {
        sink.onDelta({ type: 'text', text });
        sink.onFinish({ finishReason: 'completed', rawFinishReason: 'stop' });
      },
      end: () => {},
    }),
    replay: (response) => response,
    decodeError: () => REFUSAL,
  };
  return { protocol, requests };
}

const typesOf = (events: readonly LlmRunEvent[]) => events.map(({ type }) => type).filter((type) => !type.startsWith('llm.delta.'));

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it('sends a request when its turn comes, and says that it waits', async () => {
  const line = new NotedLine();
  const { protocol, requests } = providerThatRefusesFirst(0);
  const events: LlmRunEvent[] = [];
  const pending = runGenerate(protocol, { module: testModule(), policy: { admission: line }, onEvent: (event) => events.push(event) });
  await vi.advanceTimersByTimeAsync(1000);
  expect(typesOf(events)).toEqual(['llm.started', 'llm.queued']);
  expect(requests.count).toBe(0);

  line.next();
  doneOutcome((await pending).outcome);
  expect(typesOf(events)).toEqual(['llm.started', 'llm.queued', 'llm.requested', 'llm.ended']);
  expect(line.notes).toEqual(['ticket', 'enters', 'answered', 'leaves']);
});

it('keeps its ticket when it asks again, and tells each time how the attempt ended', async () => {
  const line = new NotedLine();
  line.sendsAtOnce = true;
  const { protocol } = providerThatRefusesFirst(2);
  const pending = runGenerate(protocol, { module: testModule(), policy: { admission: line, retry: { maxAttemptsPerStep: 3 } } });
  await vi.advanceTimersByTimeAsync(5000);
  const { outcome, events } = await pending;
  doneOutcome(outcome);
  expect(typesOf(events)).toEqual(['llm.started', 'llm.requested', 'llm.retry', 'llm.requested', 'llm.retry', 'llm.requested', 'llm.ended']);
  expect(line.notes).toEqual([
    'ticket', 'enters', 'leaves: Too many requests.', 'enters', 'leaves: Too many requests.', 'enters', 'answered', 'leaves',
  ]);
});

it('lines up again without a pause when the attempt was only meant to find out whether there is room', async () => {
  const line = new NotedLine();
  line.sendsAtOnce = true;
  line.onLeave = 'line_up_again';
  const { protocol } = providerThatRefusesFirst(20);
  const { outcome, events } = await runGenerate(protocol, {
    module: testModule(),
    policy: { admission: line, retry: { maxAttemptsPerStep: 2 } },
    onEvent: (event) => {
      if (event.type === 'llm.delta.response_header') line.onLeave = 'attempt_counts';
    },
  });
  doneOutcome(outcome);
  expect(events.filter(({ type }) => type === 'llm.requested')).toHaveLength(21);
  expect(events.filter(({ type }) => type === 'llm.retry')).toEqual([]);
});

it('fails with the refusal of the others when more waiting is pointless', async () => {
  const line = new NotedLine();
  const { protocol, requests } = providerThatRefusesFirst(0);
  const pending = runGenerate(protocol, { module: testModule(), policy: { admission: line, retry: { maxAttemptsPerStep: 5 } } });
  await vi.advanceTimersByTimeAsync(0);
  line.next({ type: 'pointless', refusal: REFUSAL });
  expect(failedOutcome((await pending).outcome).error).toEqual(REFUSAL);
  expect(requests.count).toBe(0);
});

it('asks nevertheless when the user wants it to go on without end', async () => {
  const line = new NotedLine();
  const { protocol, requests } = providerThatRefusesFirst(0);
  const pending = runGenerate(protocol, { module: testModule(), policy: { admission: line, retry: { infiniteRetry: true } } });
  await vi.advanceTimersByTimeAsync(0);
  line.next({ type: 'pointless', refusal: REFUSAL });
  doneOutcome((await pending).outcome);
  expect(requests.count).toBe(1);
});

it('is not sent any more when it is stopped while it waits', async () => {
  const line = new NotedLine();
  const { protocol, requests } = providerThatRefusesFirst(0);
  const stop = new AbortController();
  const pending = runGenerate(protocol, { module: testModule(), policy: { admission: line }, signal: stop.signal });
  await vi.advanceTimersByTimeAsync(0);
  stop.abort();
  expect((await pending).outcome.type).toBe('aborted');
  expect(requests.count).toBe(0);
  expect(line.notes).toEqual(['ticket', 'enters', 'leaves']);
});

it.each(['llm.queued', 'llm.requested'])('leaves the line when a listener fails on %s', async (type) => {
  const line = new NotedLine();
  const pending = runGenerate(providerThatRefusesFirst(0).protocol, {
    module: testModule(),
    policy: { admission: line },
    onEvent: (event) => {
      if (event.type === type) throw new Error('The listener failed.');
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  line.next();
  failedOutcome((await pending).outcome);
  expect(line.notes).toEqual(['ticket', 'enters', 'leaves']);
});

it('keeps the line of the base policy unless the other one brings its own', () => {
  const [base, extra]: LlmPolicy[] = [{ admission: new NotedLine() }, { admission: new NotedLine() }];
  expect(mergeLlmPolicies(base, { retry: { maxAttemptsPerStep: 1 } })?.admission).toBe(base!.admission);
  expect(mergeLlmPolicies(base, extra)?.admission).toBe(extra!.admission);
});
