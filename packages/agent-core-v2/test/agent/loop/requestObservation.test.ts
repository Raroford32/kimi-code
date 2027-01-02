import type { Message } from '@moonshot-ai/core/llm/message';
import type { LlmRequest } from '@moonshot-ai/core/llm/request';
import type { LlmOutcome } from '@moonshot-ai/core/llm/response';
import * as fc from 'fast-check';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { AgentLoopRequestObserver } from '#/agent/loop/requestObservation';
import type { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { AgentStateService } from '#/agent/state/agentStateService';
import type { ISessionUsageService } from '#/features/usage/session/sessionUsage';
import { SessionRequestAttributionService } from '#/session/requestAttribution/requestAttributionService';
import type { IEventDispatcher } from '#/state/eventDispatcher';
import { stubLog } from '../../_base/log/stubs';
import { recordingTelemetry, type TelemetryRecord } from '../../app/telemetry/stubs';

const tools = [{ name: 'Read', description: 'Reads a file.', parameters: { type: 'object', properties: {}, title: 'Read input' } }];

function toolResult(text: string, index = 0): Message {
  return { role: 'tool', content: [{ type: 'text', text }], toolCallId: `call_${String(index)}` };
}

describe('AgentLoopRequestObserver', () => {
  let telemetry: TelemetryRecord[];
  let observer: AgentLoopRequestObserver;

  beforeEach(() => {
    telemetry = [];
    observer = new AgentLoopRequestObserver(
      stubLog(),
      recordingTelemetry(telemetry),
      { dispatch: () => Promise.resolve() } as unknown as IEventDispatcher,
      { record: () => Promise.resolve(), status: () => ({}) } as unknown as ISessionUsageService,
      { agentId: 'main', agentContext: {} } as unknown as IAgentScopeContext,
      new AgentStateService(),
      new SessionRequestAttributionService(),
    );
  });

  function send(messages: readonly Message[], inputCacheRead: number, offered = tools): void {
    const request = {
      model: { spec: { provider: 'kimi', name: 'model' } },
      protocol: { name: 'openai' },
      profile: { systemPrompt: 'You are a test.', tools: offered },
      content: { messages },
      attributes: { kind: 'loop', turnId: 1, step: 1, modelAlias: 'model' },
    } as unknown as LlmRequest;
    const usage = { inputOther: 100, inputCacheRead, inputCacheCreation: 0, output: 10, source: 'remote' };
    const observation = observer.start(request);
    observation.attempt(request, { appliedRecoveries: [] });
    observation.settle({ type: 'done', usage } as unknown as LlmOutcome, new AbortController().signal);
  }

  /** What a cache break after `first` says about the history when `second` is sent next. */
  function prefixMatch(first: readonly Message[], second: readonly Message[]): unknown {
    send(first, 50_000);
    send(second, 0);
    return telemetry.findLast(({ event }) => event === 'cache_break_detected')?.properties?.['history_prefix_match'];
  }

  it('says after a cache break whether the history still starts as it did, exactly as a comparison of its JSON', () => {
    const letters = fc.constantFrom('a', '"', '\n', '文', '😀', '\uD800', '\uD801', '\uFFFD', '\u0000');
    const text = fc.oneof(
      fc.array(letters, { maxLength: 6 }).map((parts) => parts.join('')),
      fc.tuple(letters, fc.integer({ min: 505, max: 520 }), letters).map(([start, length, end]) => start + 'x'.repeat(length) + end),
      fc.constant('\u0000512'),
    );
    const texts = fc.array(text, { minLength: 1, maxLength: 4 });
    const edits = fc.array(fc.record({ at: fc.nat({ max: 3 }), text }), { maxLength: 2 });
    const [shorter, longer] = ['x'.repeat(600), 'x'.repeat(700)];
    const examples: [string[], { at: number; text: string }[], string[]][] = [
      [[shorter, longer], [{ at: 0, text: longer }, { at: 1, text: shorter }], []],
      [[`\uD800${shorter}`], [{ at: 0, text: `\uD801${shorter}` }], []],
    ];
    fc.assert(
      fc.property(texts, edits, fc.array(text, { maxLength: 2 }), (before, changes, added) => {
        const after = before.map((value, index) => changes.find(({ at }) => at === index)?.text ?? value);
        const isPrefix = JSON.stringify(after) === JSON.stringify(before);

        expect(prefixMatch(before.map(toolResult), [...after, ...added].map(toolResult))).toBe(isPrefix);
      }),
      { seed: 6887, numRuns: 300, examples },
    );
  });

  it('writes the tools once and long texts never as JSON to fingerprint the requests of an agent', () => {
    const messages = [toolResult(`${'long output '.repeat(100)}end of the output`)];
    const offered = structuredClone(tools);
    const stringify = vi.spyOn(JSON, 'stringify');
    onTestFinished(() => { stringify.mockRestore(); });

    send(messages, 0, offered);
    send([...messages, toolResult('ok', 1)], 0, [...offered]);

    const written = stringify.mock.results.map(({ value }) => String(value));
    expect({
      tools: written.filter((json) => json.includes('Read input')).length,
      longTexts: written.filter((json) => json.includes('end of the output')).length,
    }).toEqual({ tools: 1, longTexts: 0 });
  });
});
