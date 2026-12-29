<script setup lang="ts" generic="T">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { findOffsetIndex } from '../lib/virtualWindow';

const props = withDefaults(defineProps<{
  items: readonly T[];
  itemKey: (item: T, index: number) => string;
  itemSize: number;
  gap?: number;
  enabled?: boolean;
  overscan?: number;
  scrollRoot?: string;
  measured?: boolean;
  full?: boolean;
}>(), { gap: 0, enabled: true, overscan: 1, scrollRoot: '', measured: false, full: false });

type Entry = { key: string; index: number; space: number };

const root = ref<HTMLElement | null>(null);
const viewport = shallowRef<{ top: number; height: number } | null>(null);
const pinned = shallowRef<ReadonlySet<string>>(new Set());
const focused = ref<string | null>(null);
const sizes = shallowRef<ReadonlyMap<string, number>>(new Map());
const rowKeys = new Map<Element, string>();
let scroller: HTMLElement | null = null;
let observer: ResizeObserver | null = null;
let rowObserver: ResizeObserver | null = null;

const keys = computed(() => props.items.map(props.itemKey));
const positions = computed(() => new Map(keys.value.map((key, index) => [key, index])));
const usualSize = computed(() => {
  const known = [...sizes.value.values()].toSorted((a, b) => a - b);
  return known[known.length >> 1] ?? props.itemSize;
});
const offsets = computed(() => {
  const result = [0];
  for (const key of keys.value) result.push(result.at(-1)! + (sizes.value.get(key) ?? usualSize.value) + props.gap);
  return result;
});

function endOf(index: number): number {
  return offsets.value[index + 1]! - props.gap;
}

function visibleRange(count: number): { first: number; last: number } | null {
  const current = viewport.value ?? (props.measured ? { top: 0, height: 0 } : null);
  if (current === null) return null;
  const padding = Math.max(400, current.height * props.overscan);
  return {
    first: findOffsetIndex(offsets.value, current.top - padding),
    last: Math.min(count - 1, findOffsetIndex(offsets.value, current.top + current.height + padding) + 1),
  };
}

const layout = computed<{ entries: Entry[]; spaceAfter: number }>(() => {
  const count = keys.value.length;
  if (!props.enabled || count === 0) return { entries: [], spaceAfter: 0 };
  const chosen = new Set<number>();
  const range = props.full ? { first: 0, last: count - 1 } : visibleRange(count);
  if (range !== null) for (let i = range.first; i <= range.last; i++) chosen.add(i);
  for (const key of [...pinned.value, focused.value]) {
    const index = key === null ? undefined : positions.value.get(key);
    if (index === undefined) continue;
    chosen.add(index);
    if (!props.measured) continue;
    if (index > 0) chosen.add(index - 1);
    if (index < count - 1) chosen.add(index + 1);
  }
  if (props.measured) chosen.add(0).add(count - 1);
  const entries: Entry[] = [];
  let previous = -1;
  for (const index of [...chosen].toSorted((a, b) => a - b)) {
    const space = index === previous + 1 ? 0 : offsets.value[index]! - (previous < 0 ? 0 : endOf(previous));
    entries.push({ key: keys.value[index]!, index, space });
    previous = index;
  }
  return { entries, spaceAfter: endOf(count - 1) - (previous < 0 ? 0 : endOf(previous)) };
});

function measure(): void {
  const el = root.value;
  if (!el || !scroller) return;
  const top = scroller.getBoundingClientRect().top - el.getBoundingClientRect().top;
  const height = scroller.clientHeight;
  if (top !== viewport.value?.top || height !== viewport.value.height) viewport.value = { top, height };
}

function rowElements(el: HTMLElement): Element[] {
  return [...el.children].filter(child => !child.classList.contains('virtual-space'));
}

function measureRows(rows: readonly Element[]): void {
  const changed = new Map<string, number>();
  let resized = 0;
  for (const row of rows) {
    const key = rowKeys.get(row);
    const size = Number.parseFloat(getComputedStyle(row).height);
    if (key === undefined || !(size > 0) || size === sizes.value.get(key)) continue;
    if (sizes.value.has(key)) resized += 1;
    changed.set(key, size);
  }
  if (changed.size === 0) return;
  const mounted = new Set(rowKeys.values());
  const kept = resized * 2 > mounted.size ? [...sizes.value].filter(([key]) => mounted.has(key)) : sizes.value;
  sizes.value = new Map([...kept, ...changed]);
}

function trackRows(): void {
  if (!props.measured || props.full) return;
  const rows = root.value === null ? [] : rowElements(root.value);
  const mounted = new Set(rows);
  for (const row of rowKeys.keys()) {
    if (mounted.has(row)) continue;
    rowObserver?.unobserve(row);
    rowKeys.delete(row);
  }
  const added = rows.filter((row, i) => rowKeys.get(row) !== layout.value.entries[i]?.key);
  rows.forEach((row, i) => {
    const key = layout.value.entries[i]?.key;
    if (key !== undefined) rowKeys.set(row, key);
  });
  for (const row of added) rowObserver?.observe(row);
  measureRows(added);
}

function trackFocus(): void {
  const el = root.value;
  const active = document.activeElement;
  let key: string | null = null;
  if (el && active && active !== el && el.contains(active)) {
    let node: Element = active;
    while (node.parentElement && node.parentElement !== el) node = node.parentElement;
    key = layout.value.entries[rowElements(el).indexOf(node)]?.key ?? null;
  }
  focused.value = key;
}

function onFocusChange(): void {
  queueMicrotask(trackFocus);
}

function onFocusOut(event: FocusEvent): void {
  if (event.relatedTarget instanceof Node && root.value?.contains(event.relatedTarget)) return;
  onFocusChange();
}

async function reveal(key: string): Promise<void> {
  if (!positions.value.has(key)) return;
  pinned.value = new Set([...pinned.value, key]);
  await nextTick();
}

function release(): void {
  measure();
  if (pinned.value.size) pinned.value = new Set();
}

function unbind(): void {
  scroller?.removeEventListener('scroll', measure);
  observer?.disconnect();
  observer = null;
  rowObserver?.disconnect();
  rowObserver = null;
  rowKeys.clear();
  scroller = null;
  viewport.value = null;
}

function bind(el: HTMLElement | null): void {
  unbind();
  if (!el) return;
  scroller = (props.scrollRoot ? el.closest<HTMLElement>(props.scrollRoot) : null) ?? el.parentElement;
  if (!scroller) return;
  scroller.addEventListener('scroll', measure, { passive: true });
  if (typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(measure);
    observer.observe(scroller);
    if (props.measured) rowObserver = new ResizeObserver(entries => measureRows(entries.map(entry => entry.target)));
  }
  measure();
  trackRows();
}

watch(root, bind, { flush: 'post' });

watch(() => layout.value.entries, trackRows, { flush: 'post' });

watch([keys, offsets], ([next, nextOffsets], [previous, previousOffsets]) => {
  const current = viewport.value;
  if (!props.enabled || !scroller || !current || !previous.length) return;
  if (props.measured && current.top <= 0) return;
  const index = findOffsetIndex(previousOffsets, current.top);
  const moved = next === previous ? index : next.indexOf(previous[index]!);
  if (moved < 0) return;
  const shift = nextOffsets[moved]! - previousOffsets[index]!;
  if (shift === 0) return;
  scroller.scrollTop += shift;
  measure();
}, { flush: 'post' });

onBeforeUnmount(unbind);

defineExpose({ reveal, release });
</script>

<template>
  <template v-if="!enabled"><slot v-for="(item, index) in items" :key="itemKey(item, index)" :item="item" :index="index" /></template>
  <div v-else ref="root" class="virtual-list" @focusin="onFocusChange" @focusout="onFocusOut">
    <template v-for="entry in layout.entries" :key="entry.key">
      <div v-if="entry.space > 0" class="virtual-space" aria-hidden="true" :style="{ height: `${entry.space}px` }" />
      <slot :item="items[entry.index]!" :index="entry.index" />
    </template>
    <div v-if="layout.spaceAfter > 0" class="virtual-space" aria-hidden="true" :style="{ height: `${layout.spaceAfter}px` }" />
  </div>
</template>

<style scoped>
.virtual-list { min-width: 0; overflow-anchor: none; }
.virtual-space { pointer-events: none; overflow-anchor: none; }
</style>
