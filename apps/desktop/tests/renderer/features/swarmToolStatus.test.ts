// @vitest-environment jsdom
import { createApp, h, nextTick, shallowRef, type App } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ResolveSwarmMembersKey } from '../../../src/renderer/client/contracts';
import type { SwarmMember, SwarmProgress } from '../../../src/renderer/core/client';
import type { ToolCall } from '../../../src/renderer/core/client/types';
import SwarmTool from '../../../src/renderer/features/chat/tool-calls/SwarmTool.vue';
import { createKimiI18n } from '../../../src/renderer/i18n';

const NOW = Date.parse('2026-12-29T08:00:00.000Z');
const at = (seconds: number): string => new Date(NOW + seconds * 1000).toISOString();
const ITEMS = Array.from({ length: 10 }, (_, i) => `file-${i + 1}.ts`);

function progress(over: Partial<SwarmProgress> = {}): SwarmProgress {
  return { total: 10, queued: 6, running: 2, suspended: 1, completed: 1, failed: 0, aborted: 0, ...over };
}

function swarm(state: SwarmProgress | undefined, over: Partial<ToolCall> = {}): ToolCall {
  return {
    id: 'call-1', name: 'AgentSwarm', arg: JSON.stringify({ description: 'Audit', prompt_template: 'Audit {{item}}', items: ITEMS }), status: 'running',
    swarm: { started: [], progress: state }, ...over,
  };
}

function member(index: number, over: Partial<SwarmMember> = {}): SwarmMember {
  return { id: `agent-${index}`, agentId: `agent-${index}`, name: `Audit #${index} (coder)`, phase: 'working', swarmIndex: index, ...over };
}

let app: App | undefined;
let host: HTMLDivElement;
const tool = shallowRef<ToolCall>(swarm(undefined));
const members = shallowRef<SwarmMember[]>([]);

function show(next: ToolCall, list: SwarmMember[] = [], locale: 'en' | 'zh' = 'en'): void {
  tool.value = next;
  members.value = list;
  app = createApp({ render: () => h(SwarmTool, { tool: tool.value }) });
  app.use(createKimiI18n({ locale }));
  app.provide(ResolveSwarmMembersKey, () => members.value);
  app.mount(host);
}

const lines = (): string[] => [...host.querySelectorAll('.sw-status div')].map((line) => line.textContent.trim());
const rowStates = (): string[] => [...host.querySelectorAll('.sw-row .sw-state')].map((state) => state.textContent.trim());

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  host = document.createElement('div');
  document.body.append(host);
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('what a running swarm is waiting for', () => {
  it.each([
    {
      state: 'waiting for a retry',
      over: { waitReason: 'rate_limit', nextAttemptAt: at(65), lastError: '[provider.rate_limit] Too many requests' },
      en: ['2 in progress · 6 queued · 1 waiting to retry', 'Rate limited by the model provider. Next try in 1m 5s', 'Last error: Too many requests'],
      zh: ['2 个进行中 · 6 个排队中 · 1 个等待重试', '模型服务限流，1 分钟 5 秒后重试', '最近一次错误：Too many requests'],
    },
    {
      state: 'held because memory is nearly used up',
      over: { suspended: 0, queued: 7, waitReason: 'low_memory' },
      en: ['2 in progress · 7 queued', 'Memory is nearly used up. New subagents start when there is room again'],
      zh: ['2 个进行中 · 7 个排队中', '内存即将用尽，有空余后继续启动子任务'],
    },
    {
      state: 'held because the server is under pressure',
      over: { suspended: 0, queued: 7, waitReason: 'host_pressure', nextAttemptAt: at(3) },
      en: ['2 in progress · 7 queued', 'The server is under heavy load. New subagents start when it recovers'],
      zh: ['2 个进行中 · 7 个排队中', '服务器负载较高，恢复后继续启动子任务'],
    },
    {
      state: 'at the concurrency limit',
      over: { suspended: 0, queued: 6, failed: 1, waitReason: 'concurrency_limit' },
      en: ['2 in progress · 6 queued · 1 failed', 'Concurrency limit reached. The next subagent starts when one finishes'],
      zh: ['2 个进行中 · 6 个排队中 · 1 个失败', '已达到并发上限，有子任务结束后再启动下一个'],
    },
    {
      state: 'between two launches',
      over: { suspended: 0, queued: 7, waitReason: 'launch_pacing', nextAttemptAt: at(1), lastError: 'An old error' },
      en: ['2 in progress · 7 queued'],
      zh: ['2 个进行中 · 7 个排队中'],
    },
    {
      state: 'at the limit of the model provider for requests at once',
      over: { suspended: 0, queued: 0, running: 9, waitingForModel: 6, waitReason: 'launch_pacing' },
      en: ['9 in progress', 'The model provider takes no more requests at once. Subagents waiting for their turn: 6'],
      zh: ['9 个进行中', '已达到模型服务的并发请求上限，6 个子任务正在排队'],
    },
    {
      state: 'waiting for a reason this page does not know',
      over: { suspended: 0, queued: 7, waitReason: 'full_moon' as never },
      en: ['2 in progress · 7 queued'],
      zh: ['2 个进行中 · 7 个排队中'],
    },
  ] satisfies { state: string; over: Partial<SwarmProgress>; en: string[]; zh: string[] }[])('is told when it is $state, in both languages', ({ over, en, zh }) => {
    show(swarm(progress(over)));
    expect(lines()).toEqual(en);
    app!.unmount();
    show(swarm(progress(over)), [], 'zh');
    expect(lines()).toEqual(zh);
  });

  it('counts down to the next try every second and stops the clock when the wait is over', async () => {
    show(swarm(progress({ waitReason: 'rate_limit', nextAttemptAt: at(3) })));
    const wait = () => lines()[1];
    expect(wait()).toBe('Rate limited by the model provider. Next try in 3s');
    await vi.advanceTimersByTimeAsync(1000);
    expect(wait()).toBe('Rate limited by the model provider. Next try in 2s');
    await vi.advanceTimersByTimeAsync(2000);
    expect(wait()).toBe('Rate limited by the model provider');
    tool.value = swarm(progress({ suspended: 0, running: 3 }));
    await nextTick();
    expect(lines()).toEqual(['3 in progress · 6 queued']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows on each paused subagent when it tries again and why it waits', async () => {
    show(swarm(undefined), [
      member(1, { phase: 'suspended', suspendedReason: 'Provider rate limit', attempt: 3, retryAt: at(12) }),
      member(2, { phase: 'suspended', suspendedReason: 'Provider rate limit' }),
      member(3),
    ]);
    expect(rowStates()).toEqual(['Retry in 12s', 'Paused', 'Running']);
    expect(host.querySelector('.sw-row')!.getAttribute('aria-description')).toBe('Provider rate limit\nAttempt 3');
    await vi.advanceTimersByTimeAsync(12_000);
    expect(rowStates()).toEqual(['Waiting to retry', 'Paused', 'Running']);
    members.value = [member(1), member(3)];
    await nextTick();
    expect(rowStates()).toEqual(['Running', 'Running']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not have a screen reader announce the countdown', () => {
    show(swarm(progress({ waitReason: 'rate_limit', nextAttemptAt: at(30) })), [member(1, { phase: 'suspended', retryAt: at(30) })]);
    const live = [...host.querySelectorAll('[aria-live], [role="status"], [role="alert"], [role="timer"]')];
    expect(live.map((region) => region.textContent).join('')).not.toContain('30s');
    expect(host.textContent).toContain('30s');
  });
});

describe('what a finished swarm says', () => {
  const result = (summary: string): Partial<ToolCall> => ({ status: 'ok', output: [`<agent_swarm_result><summary>${summary}</summary></agent_swarm_result>`] });

  it('counts the members that failed or were stopped, and says nothing when all of them completed', async () => {
    show(swarm(progress({ waitReason: 'host_pressure' }), result('completed: 7, failed: 2, aborted: 1')));
    expect(lines()).toEqual(['7 completed · 2 failed · 1 cancelled']);
    tool.value = swarm(undefined, result('completed: 8, failed: 2'));
    await nextTick();
    expect(lines()).toEqual(['8 completed · 2 failed']);
    tool.value = swarm(undefined, result('completed: 10'));
    await nextTick();
    expect(host.querySelector('.sw-status')).toBeNull();
  });
});
