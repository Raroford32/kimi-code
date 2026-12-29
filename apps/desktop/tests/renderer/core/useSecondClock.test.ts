// @vitest-environment jsdom
import { createApp, h, nextTick, ref, type App } from 'vue';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useSecondClock } from '../../../src/renderer/core/composables';

const NOW = Date.parse('2026-12-29T08:00:00.000Z');
const apps: App[] = [];

function mountClock(needed = ref(true)): { needed: typeof needed; seconds: () => number; unmount: () => void } {
  const host = document.createElement('div');
  const app = createApp({
    setup() {
      const now = useSecondClock(() => needed.value);
      return () => h('time', String((now.value - NOW) / 1000));
    },
  });
  app.mount(host);
  apps.push(app);
  return { needed, seconds: () => Number(host.textContent), unmount: () => app.unmount() };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('ticks everywhere with one timer, and stops it with the last one that needs it', async () => {
  const clocks = [mountClock(), mountClock()];
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(clocks.map((clock) => clock.seconds())).toEqual([3, 3]);

  clocks[0]!.needed.value = false;
  await nextTick();
  expect(vi.getTimerCount()).toBe(1);
  clocks[1]!.unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it('has the right time at once when it is needed again', async () => {
  const clock = mountClock(ref(false));
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(60_000);
  clock.needed.value = true;
  await nextTick();
  expect(clock.seconds()).toBe(60);
  expect(mountClock().seconds()).toBe(60);
});

it('holds still while the page is hidden', async () => {
  const clock = mountClock();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  await vi.advanceTimersByTimeAsync(5_000);
  expect(clock.seconds()).toBe(0);
  visibility.mockReturnValue('visible');
  await vi.advanceTimersByTimeAsync(1_000);
  expect(clock.seconds()).toBe(6);
});
