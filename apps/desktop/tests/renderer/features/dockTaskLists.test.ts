// @vitest-environment jsdom
import { createApp, h, nextTick, shallowRef, type App, type Component } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TaskItem } from '../../../src/renderer/core/client/types';
import SubagentGrid from '../../../src/renderer/features/chat/dock/SubagentGrid.vue';
import TasksPane from '../../../src/renderer/features/chat/dock/TasksPane.vue';
import { createKimiI18n } from '../../../src/renderer/i18n';

const COUNT = 1_000;
const NOW = Date.parse('2026-12-29T08:00:00.000Z');
const ago = (seconds: number): string => new Date(NOW - seconds * 1000).toISOString();

const tasks = shallowRef<TaskItem[]>([]);
let app: App;
let host: HTMLDivElement;

function task(index: number, kind: string, over: Partial<TaskItem> = {}): TaskItem {
  return { id: `t${index}`, name: `Task ${index}`, kind, state: 'run', startedAt: ago(5), meta: 'what it does', runInBackground: true, ...over };
}

async function mount(component: Component, kind: string): Promise<void> {
  tasks.value = Array.from({ length: COUNT }, (_, i) => task(i + 1, kind));
  host = document.createElement('div');
  host.className = 'dock-work-body';
  document.body.append(host);
  app = createApp({ render: () => h(component, { tasks: tasks.value }) });
  app.use(createKimiI18n({ locale: 'en' }));
  app.mount(host);
  await nextTick();
  await nextTick();
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(250);
});

afterEach(() => {
  app.unmount();
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const LISTS = [
  { list: 'the task list', component: TasksPane, kind: 'bash', row: '.tp-row', time: '.tp-time' },
  { list: 'the subagent cards', component: SubagentGrid, kind: 'subagent', row: '.sg-card', time: '.sg-time' },
];

describe.each(LISTS)('$list with 1,000 entries', ({ component, kind, row, time }) => {
  it('puts only the entries around the visible part into the page and says how long the list is', async () => {
    await mount(component, kind);
    const items = [...host.querySelectorAll('[role="listitem"]')];
    expect(host.querySelectorAll(row).length).toBe(items.length);
    expect(items.length).toBeLessThan(60);
    expect(items.map((item) => item.getAttribute('aria-posinset')).slice(0, 5)).toEqual(['1', '2', '3', '4', '5']);
    expect(items.at(-1)!.getAttribute('aria-posinset')).toBe(String(COUNT));
    expect(new Set(items.map((item) => item.getAttribute('aria-setsize')))).toEqual(new Set([String(COUNT)]));
  });

  it('counts the time of a running entry up every second, keeps the time of a finished one and stops the clock with the last', async () => {
    await mount(component, kind);
    tasks.value = [task(1, kind), task(2, kind, { state: 'done', durationMs: 65_000 })];
    await nextTick();
    const times = () => [...host.querySelectorAll(time)].map((element) => element.textContent.trim());
    expect(times()).toEqual(['5s', '1m 5s']);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(times()).toEqual(['7s', '1m 5s']);
    tasks.value = tasks.value.map((entry) => ({ ...entry, state: 'done', durationMs: 7_000 }));
    await nextTick();
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('fills each row of subagent cards with as many cards as fit and numbers them through', async () => {
  const styles = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
    const style = styles(element);
    if (element.classList.contains('sg-row')) Object.defineProperty(style, 'gridTemplateColumns', { value: '180px 180px 180px' });
    return style;
  });
  await mount(SubagentGrid, 'subagent');
  const rows = [...host.querySelectorAll('.sg-row')];
  expect(rows[0]!.querySelectorAll('.sg-card')).toHaveLength(3);
  expect([...rows[1]!.querySelectorAll('.sg-num')].map((number) => number.textContent)).toEqual(['04', '05', '06']);
  expect(rows.at(-1)!.querySelector('.sg-num')!.textContent).toBe('1000');
});
