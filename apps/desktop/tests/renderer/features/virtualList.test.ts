// @vitest-environment jsdom
import { createApp, defineComponent, h, nextTick, reactive, ref, type App } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import VirtualList from '../../../src/renderer/features/chat/VirtualList.vue';

const VIEWPORT = 200;
const SIZE = 36;
const GAP = 4;

const state = reactive({ count: 200, start: 0, enabled: true });
let app: App | null = null;
let rawTop = 0;
let scroller: HTMLElement;
const listRef = ref<{ reveal: (key: string) => Promise<void>; release: () => void } | null>(null);

function list(): HTMLElement {
  return scroller.querySelector<HTMLElement>('.virtual-list')!;
}

function offsetInList(el: Element): number {
  let top = 0;
  let previous: Element | null = null;
  for (const child of list().children) {
    if (child.classList.contains('row') && previous?.classList.contains('row')) top += GAP;
    if (child === el) return top;
    top += child.classList.contains('virtual-space') ? parseFloat((child as HTMLElement).style.height) : SIZE;
    previous = child;
  }
  return top;
}

function listHeight(): number {
  const last = list().lastElementChild;
  return last ? offsetInList(last) + (last.classList.contains('virtual-space') ? parseFloat((last as HTMLElement).style.height) : SIZE) : 0;
}

function rect(top: number, height: number): DOMRect {
  return { top, bottom: top + height, left: 0, right: 200, width: 200, height, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}

function rectOf(el: Element): DOMRect {
  if (el === scroller) return rect(0, VIEWPORT);
  if (el === list()) return rect(-rawTop, listHeight());
  if (el.parentElement === list()) return rect(-rawTop + offsetInList(el), el.classList.contains('row') ? SIZE : parseFloat((el as HTMLElement).style.height));
  return rect(0, 0);
}

function rows(): string[] {
  return [...scroller.querySelectorAll<HTMLElement>('.row')].map(el => el.dataset.key!);
}

function row(key: string): HTMLElement | null {
  return scroller.querySelector<HTMLElement>(`.row[data-key="${key}"]`);
}

async function scrollTo(top: number): Promise<void> {
  rawTop = top;
  scroller.dispatchEvent(new Event('scroll'));
  await nextTick();
}

beforeEach(async () => {
  rawTop = 0;
  state.count = 200;
  state.start = 0;
  state.enabled = true;
  vi.stubGlobal('ResizeObserver', class { observe(): void {} disconnect(): void {} });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return rectOf(this);
  });
  scroller = document.createElement('div');
  scroller.className = 'scroll-root';
  Object.defineProperties(scroller, {
    clientHeight: { configurable: true, get: () => VIEWPORT },
    scrollTop: { configurable: true, get: () => rawTop, set: (value: number) => { rawTop = value; } },
  });
  document.body.append(scroller);
  await mount();
});

async function mount(): Promise<void> {
  app = createApp(defineComponent(() => () => h(VirtualList<number>, {
    ref: listRef,
    items: Array.from({ length: state.count }, (_, i) => state.start + i),
    itemKey: (item: number) => `k${item}`,
    itemSize: SIZE,
    gap: GAP,
    enabled: state.enabled,
    scrollRoot: '.scroll-root',
  }, {
    default: ({ item }: { item: number }) => h('button', { class: 'row', 'data-key': `k${item}` }, String(item)),
  })));
  app.mount(scroller);
  await nextTick();
}

afterEach(() => {
  app?.unmount();
  app = null;
  scroller.remove();
  vi.restoreAllMocks();
});

describe('VirtualList', () => {
  it('renders only the rows around the viewport with exact spacers', async () => {
    const stride = SIZE + GAP;
    const total = 199 * stride + SIZE;
    expect(rows().length).toBeLessThan(40);
    expect(rows()[0]).toBe('k0');
    expect(listHeight()).toBe(total);

    await scrollTo(100 * stride);
    expect(rows()).toContain('k100');
    expect(rows()).not.toContain('k0');
    expect(listHeight()).toBe(total);
    expect(rectOf(row('k100')!).top).toBe(0);
    expect(rectOf(row('k104')!).top).toBe(4 * stride);
  });

  it('reveals a distant row without scrolling and drops it after release', async () => {
    const stride = SIZE + GAP;
    await listRef.value!.reveal('k180');
    expect(rawTop).toBe(0);
    expect(row('k180')).not.toBeNull();
    expect(rectOf(row('k180')!).top).toBe(180 * stride);
    expect(listHeight()).toBe(199 * stride + SIZE);

    listRef.value!.release();
    await nextTick();
    expect(row('k180')).toBeNull();
  });

  it('keeps the focused row mounted after it scrolls out of range', async () => {
    row('k2')!.focus();
    row('k2')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await Promise.resolve();
    await scrollTo(150 * (SIZE + GAP));
    expect(row('k2')).not.toBeNull();
    expect(document.activeElement).toBe(row('k2'));
  });

  it('keeps the first visible row in place when rows are prepended', async () => {
    const stride = SIZE + GAP;
    await scrollTo(100 * stride);
    state.start = -20;
    state.count = 220;
    await nextTick();
    await nextTick();
    expect(rawTop).toBe(120 * stride);
    expect(rectOf(row('k100')!).top).toBe(0);
  });

  it('starts virtualizing when it becomes enabled after mount', async () => {
    app!.unmount();
    state.enabled = false;
    await mount();
    state.enabled = true;
    await nextTick();
    await nextTick();
    expect(rows()[0]).toBe('k0');
    expect(rows().length).toBeLessThan(40);
    await scrollTo(100 * (SIZE + GAP));
    expect(rows()).toContain('k100');
  });

  it('renders every row without spacers when disabled', async () => {
    state.count = 30;
    state.enabled = false;
    await nextTick();
    expect(rows()).toHaveLength(30);
    expect(scroller.querySelector('.virtual-list, .virtual-space')).toBeNull();
  });
});

describe('VirtualList with measured rows', () => {
  const GUESS = 20;
  const rowHeight = (index: number): number => heights.get(index) ?? SIZE;
  const heights = new Map<number, number>();
  const options = reactive({ count: 1_000, full: false });
  let resized: ((entries: ResizeObserverEntry[]) => void)[] = [];

  function mountMeasured(): void {
    app!.unmount();
    app = createApp(defineComponent(() => () => h(VirtualList<number>, {
      items: Array.from({ length: options.count }, (_, i) => i),
      itemKey: (item: number) => `k${item}`,
      itemSize: GUESS,
      measured: true,
      full: options.full,
      scrollRoot: '.scroll-root',
    }, {
      default: ({ item }: { item: number }) => h('button', { class: 'row', 'data-key': `k${item}`, style: { height: `${rowHeight(item)}px` } }, String(item)),
    })));
    app.mount(scroller);
  }

  function heightOf(el: Element): number {
    return parseFloat((el as HTMLElement).style.height);
  }

  function topOf(key: string): number {
    let top = -rawTop;
    for (const child of list().children) {
      if (child === row(key)) return top;
      top += heightOf(child);
    }
    throw new Error(`${key} is not mounted`);
  }

  const total = (): number => [...list().children].reduce((sum, child) => sum + heightOf(child), 0);

  beforeEach(async () => {
    heights.clear();
    options.count = 1_000;
    options.full = false;
    resized = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: (entries: ResizeObserverEntry[]) => void) { resized.push(callback); }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    });
    mountMeasured();
    await nextTick();
    await nextTick();
  });

  function reportResize(key: string): Promise<void> {
    for (const callback of resized) callback([{ target: row(key)! } as unknown as ResizeObserverEntry]);
    return nextTick();
  }

  it('takes the height of its rows from the page instead of the guess', () => {
    expect(rows().length).toBeLessThan(40);
    expect(total()).toBe(1_000 * SIZE);
  });

  it('keeps both ends of the list and the rows next to the focused one in the page, so that Tab reaches every row', async () => {
    await scrollTo(400 * SIZE);
    expect(rows()[0]).toBe('k0');
    expect(rows().at(-1)).toBe('k999');
    expect(rows()).toContain('k400');
    expect(rows().length).toBeLessThan(40);
    row('k400')!.focus();
    row('k400')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await Promise.resolve();
    await scrollTo(0);
    const mounted = rows();
    const focused = mounted.indexOf('k400');
    expect(mounted.slice(focused - 1, focused + 2)).toEqual(['k399', 'k400', 'k401']);
    expect(document.activeElement).toBe(row('k400'));
  });

  it('does not drop the row that is about to get the focus from one far outside the visible part', async () => {
    await scrollTo(400 * SIZE);
    row('k400')!.focus();
    row('k400')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await Promise.resolve();
    await scrollTo(0);
    const next = row('k401')!;
    const between = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(document.body);
    row('k400')!.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: next }));
    await nextTick();
    expect(next.isConnected).toBe(true);
    between.mockRestore();
    next.focus();
    await nextTick();
    await nextTick();
    expect(document.activeElement).toBe(next);
    expect(rows()).toContain('k402');
  });

  it('keeps what the reader looks at in place when a row above it grows, and gives the row its own height for good', async () => {
    await scrollTo(100 * SIZE);
    const before = topOf('k101');
    heights.set(95, 300);
    row('k95')!.style.height = '300px';
    await reportResize('k95');
    expect(topOf('k101')).toBe(before);
    expect(total()).toBe(999 * SIZE + 300);
    await scrollTo(500 * SIZE);
    expect(row('k95')).toBeNull();
    expect(total()).toBe(999 * SIZE + 300);
  });

  it('forgets the heights it knew when a new font size changes all rows', async () => {
    await scrollTo(20 * SIZE);
    const mounted = rows();
    for (let i = 0; i < 1_000; i++) heights.set(i, 48);
    for (const key of mounted) row(key)!.style.height = '48px';
    for (const callback of resized) callback(mounted.map((key) => ({ target: row(key)! }) as unknown as ResizeObserverEntry));
    await nextTick();
    await nextTick();
    expect(total()).toBe(1_000 * 48);
  });

  it('renders every row on demand without replacing the ones on screen', async () => {
    options.count = 200;
    await nextTick();
    const first = row('k0');
    options.full = true;
    await nextTick();
    expect(rows()).toHaveLength(200);
    expect(row('k0')).toBe(first);
    expect(list().querySelector('.virtual-space')).toBeNull();
    options.full = false;
    await nextTick();
    expect(rows().length).toBeLessThan(40);
    expect(row('k0')).toBe(first);
  });
});
