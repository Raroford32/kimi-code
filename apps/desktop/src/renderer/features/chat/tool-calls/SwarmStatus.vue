<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { SwarmCardCounts, SwarmProgress } from '../../../core/client';
import { useSecondClock } from '../../../core/composables';
import { Icon, Tooltip } from '../../../ui';
import { swarmStatusTexts } from './swarmStatus';

const props = defineProps<{ counts: SwarmCardCounts; running: boolean; progress?: SwarmProgress }>();

const { t, locale } = useI18n();

const countsDown = computed(() => props.running && props.progress?.waitReason === 'rate_limit' && props.progress.nextAttemptAt !== undefined);
const now = useSecondClock(() => countsDown.value);
const texts = computed(() => swarmStatusTexts(t, locale.value, {
  counts: props.counts,
  running: props.running,
  progress: props.progress,
  now: countsDown.value ? now.value : 0,
}));
</script>

<template>
  <div v-if="texts.counts || texts.wait" class="sw-status">
    <div v-if="texts.counts">{{ texts.counts }}</div>
    <div v-if="texts.wait" class="sw-wait">
      <Icon name="clock" size="sm" aria-hidden="true" />
      <span>{{ texts.wait }}</span>
    </div>
    <Tooltip v-if="texts.error" :text="texts.error" :max-lines="20">
      <div class="sw-last-error" tabindex="0" role="note">{{ texts.error }}</div>
    </Tooltip>
  </div>
</template>

<style scoped>
.sw-status {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
  color: var(--color-text-muted);
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  font-variant-numeric: tabular-nums;
}
.sw-wait {
  display: flex;
  align-items: flex-start;
  gap: var(--space-1);
}
.sw-wait :deep(.kw-icon) {
  flex: none;
  height: 1lh;
}
.sw-last-error {
  align-self: flex-start;
  max-width: 100%;
  overflow: hidden;
  color: var(--color-text-faint);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sw-last-error:focus-visible {
  outline: none;
  border-radius: var(--radius-xs);
  box-shadow: var(--p-focus-ring);
}
</style>
