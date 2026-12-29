// @vitest-environment jsdom
import { createApp, h, nextTick, shallowRef, type App } from 'vue';
import { afterEach, beforeEach, expect, it } from 'vitest';

import OutputPanel from '../../../src/renderer/features/chat/tool-calls/OutputPanel.vue';

const lines = shallowRef<string[]>([]);
let app: App;
let host: HTMLDivElement;

const shown = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.op > div')];
const numbered = (from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`);

beforeEach(() => {
  lines.value = numbered(1, 300);
  host = document.createElement('div');
  app = createApp({ render: () => h(OutputPanel, { lines: lines.value }) });
  app.mount(host);
});

afterEach(() => app.unmount());

it('keeps the elements of the lines that stay when the first part of the output is dropped', async () => {
  const before = shown();
  lines.value = numbered(201, 320);
  await nextTick();
  expect(shown().map((line) => line.textContent)).toEqual(numbered(201, 320));
  expect(shown().filter((line) => before.includes(line))).toHaveLength(100);

  const later = shown();
  lines.value = numbered(301, 330);
  await nextTick();
  expect(shown().filter((line) => later.includes(line))).toHaveLength(20);
  expect(shown().map((line) => line.textContent)).toEqual(numbered(301, 330));
});

it('shows output that has nothing in common with the previous one, and lines that repeat', async () => {
  lines.value = ['same', 'same', 'same', 'end'];
  await nextTick();
  expect(shown().map((line) => line.textContent)).toEqual(['same', 'same', 'same', 'end']);
  lines.value = ['same', 'end', 'same'];
  await nextTick();
  expect(shown().map((line) => line.textContent)).toEqual(['same', 'end', 'same']);
  lines.value = [];
  await nextTick();
  expect(shown()).toEqual([]);
});
