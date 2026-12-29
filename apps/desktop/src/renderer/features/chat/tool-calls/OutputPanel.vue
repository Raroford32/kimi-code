<script setup lang="ts">
import { computed } from 'vue';

const props = withDefaults(
  defineProps<{
    lines?: string[];
    emptyText?: string;
    note?: string;
  }>(),
  { lines: undefined, emptyText: '', note: '' },
);

const output = computed<{ readonly lines: readonly string[]; readonly firstKey: number }>((previous) => {
  const lines = props.lines ?? [];
  if (previous === undefined || lines[0] === previous.lines[0]) return { lines, firstKey: previous?.firstKey ?? 0 };
  const dropped = previous.lines.findIndex((line, i) => line === lines[0] && previous.lines[i + 1] === lines[1]);
  return { lines, firstKey: previous.firstKey + (dropped === -1 ? previous.lines.length : dropped) };
});
</script>

<template>
  <div class="op">
    <div v-if="output.lines.length === 0 && emptyText" class="op-empty">{{ emptyText }}</div>
    <div v-if="note" class="op-note">{{ note }}</div>
    <div v-for="(line, i) in output.lines" :key="output.firstKey + i">{{ line }}</div>
  </div>
</template>

<style scoped>
.op {
  font-family: var(--font-mono);
  font-size: var(--content-font-size);
  line-height: 1.571;
  font-feature-settings: "liga" 0, "calt" 0;
  font-variant-ligatures: none;
  color: var(--color-text);
  white-space: pre-wrap;
  word-break: break-word;
  text-autospace: no-autospace;
  max-height: calc(12 * 1lh);
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}
.op-empty,
.op-note {
  color: var(--color-text-faint);
  font-style: italic;
}
</style>
