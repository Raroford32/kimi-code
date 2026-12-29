// @vitest-environment jsdom
import { createApp, h, nextTick, ref, shallowRef, type App } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RenderAllRowsKey, ResolveSwarmMembersKey } from '../../../src/renderer/client/contracts';
import { panelApiKey, type PanelApi } from '../../../src/renderer/client/panel';
import type { SwarmMember } from '../../../src/renderer/core/client';
import type { ToolCall } from '../../../src/renderer/core/client/types';
import SwarmTool from '../../../src/renderer/features/chat/tool-calls/SwarmTool.vue';
import { createKimiI18n } from '../../../src/renderer/i18n';

const COUNT = 1_000;
const ROW_HEIGHT = 29;
const VIEWPORT_HEIGHT = 300;
const ROWS_ON_SCREEN = Math.ceil(VIEWPORT_HEIGHT / ROW_HEIGHT);

function swarm(count: number): ToolCall {
  return {
    id: 'call-1', name: 'AgentSwarm', status: 'running',
    arg: JSON.stringify({ description: 'Audit', prompt_template: 'Audit {{item}}', items: Array.from({ length: count }, (_, i) => `file-${i + 1}.ts`) }),
  };
}

function member(number: number, over: Partial<SwarmMember> = {}): SwarmMember {
  return { id: `agent-${number}`, agentId: `agent-${number}`, name: `Audit #${number} (coder)`, phase: 'working', swarmIndex: number, ...over };
}

const tool = shallowRef<ToolCall>(swarm(COUNT));
const members = shallowRef<SwarmMember[]>([]);
const renderAll = ref(false);
const openAgent = vi.fn<(target: string) => void>();
let app: App;
let host: HTMLDivElement;

const viewport = (): HTMLElement => host.querySelector<HTMLElement>('.ui-scroll-area__viewport')!;
const rows = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.sw-member')];
const numbers = (): number[] => rows().map((row) => Number(row.querySelector('.sw-idx')!.textContent));

async function scrollTo(top: number): Promise<void> {
  viewport().scrollTop = top;
  viewport().dispatchEvent(new Event('scroll'));
  await nextTick();
}

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const top = this.classList.contains('virtual-list') ? -this.parentElement!.scrollTop : 0;
    return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) };
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(VIEWPORT_HEIGHT);
  tool.value = swarm(COUNT);
  members.value = Array.from({ length: COUNT }, (_, i) => member(i + 1));
  renderAll.value = false;
  openAgent.mockClear();
  host = document.createElement('div');
  document.body.append(host);
  app = createApp({ render: () => h(SwarmTool, { tool: tool.value }) });
  app.use(createKimiI18n({ locale: 'en' }));
  app.provide(ResolveSwarmMembersKey, () => members.value);
  app.provide(RenderAllRowsKey, renderAll);
  app.provide(panelApiKey, { openAgent } as unknown as PanelApi);
  app.mount(host);
  await nextTick();
});

afterEach(() => {
  app.unmount();
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a swarm card with 1,000 members', () => {
  it('puts only the rows around the visible part of the list into the page', async () => {
    const budget = ROWS_ON_SCREEN * 4;
    expect(numbers().slice(0, ROWS_ON_SCREEN)).toEqual(Array.from({ length: ROWS_ON_SCREEN }, (_, i) => i + 1));
    expect(rows().length).toBeLessThan(budget);
    await scrollTo(500 * ROW_HEIGHT);
    expect(numbers()).toEqual(expect.arrayContaining(Array.from({ length: ROWS_ON_SCREEN }, (_, i) => 501 + i)));
    expect(rows().length).toBeLessThan(budget);
  });

  it('tells assistive technology how long the list is and where each row stands in it', async () => {
    await scrollTo(500 * ROW_HEIGHT);
    const list = host.querySelector('[role="list"]')!;
    expect(list.getAttribute('aria-label')).toBe('Audit');
    const items = [...list.querySelectorAll('[role="listitem"]')];
    expect(items.map((item) => Number(item.getAttribute('aria-posinset')))).toEqual(numbers());
    expect(new Set(items.map((item) => item.getAttribute('aria-setsize')))).toEqual(new Set([String(COUNT)]));
    expect([...list.children].filter((child) => child.getAttribute('role') !== 'listitem').every((child) => child.getAttribute('aria-hidden') === 'true')).toBe(true);
  });

  it('opens the member of the row that is clicked after scrolling', async () => {
    await scrollTo(500 * ROW_HEIGHT);
    rows().find((row) => row.textContent.includes('#505'))!.querySelector('button')!.click();
    expect(openAgent.mock.calls).toEqual([['agent-505']]);
  });

  it('touches only the row of the member that changed', async () => {
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver((records) => changes.push(...records));
    observer.observe(host.querySelector('.sw-members')!, { attributes: true, characterData: true, childList: true, subtree: true });
    members.value = members.value.map((current) => (current.swarmIndex === 7 ? member(7, { phase: 'completed' }) : current));
    await nextTick();
    await Promise.resolve();
    observer.disconnect();
    expect(rows()[6]!.textContent).toContain('Finished');
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.every((change) => rows()[6]!.contains(change.target))).toBe(true);
  });

  it('changes no row when a member far from the visible part changes', async () => {
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver((records) => changes.push(...records));
    observer.observe(host.querySelector('.sw-members')!, { attributes: true, characterData: true, childList: true, subtree: true });
    members.value = members.value.map((current) => (current.swarmIndex === 700 ? member(700, { phase: 'completed' }) : current));
    await nextTick();
    await Promise.resolve();
    observer.disconnect();
    expect(host.querySelector('.sw-count')!.textContent).toBe('1 / 1000');
    expect(changes).toEqual([]);
  });

  it('puts every row into the page while the conversation is searched or selected as a whole', async () => {
    tool.value = swarm(200);
    members.value = members.value.slice(0, 200);
    await nextTick();
    expect(rows().length).toBeLessThan(ROWS_ON_SCREEN * 4);
    renderAll.value = true;
    await nextTick();
    expect(numbers()).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    renderAll.value = false;
    await nextTick();
    expect(rows().length).toBeLessThan(ROWS_ON_SCREEN * 4);
  });
});
