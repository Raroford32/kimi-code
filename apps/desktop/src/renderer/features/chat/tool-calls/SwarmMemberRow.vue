<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { SwarmCardRow } from '../../../core/client';
import { useSecondClock } from '../../../core/composables';
import { Icon, Spinner, Tooltip } from '../../../ui';
import { swarmRowStateText } from './swarmStatus';
import { canExpandSwarmRow, SWARM_ROW_STATUS_KEYS, swarmRowPanelTarget, swarmRowStatus, type SwarmRowStatus } from './toolArgs';

const HINT_MAX_CHARS = 400;

const ROW_STATUS_ICONS: Record<Exclude<SwarmRowStatus, 'running'>, string> = {
  queued: 'clock',
  suspended: 'pause',
  error: 'alert-triangle',
  cancelled: 'close',
  finished: 'circle-check',
  ended: 'circle-help',
};

const props = defineProps<{ row: SwarmCardRow; open: boolean; swarmRunning: boolean }>();
const emit = defineEmits<{ activate: [] }>();

const { t, locale } = useI18n();

const status = computed(() => swarmRowStatus(props.row));
const statusLabel = computed(() => t(SWARM_ROW_STATUS_KEYS[status.value]));
const icon = computed(() => (status.value === 'running' ? undefined : ROW_STATUS_ICONS[status.value]));
const opensPanel = computed(() => swarmRowPanelTarget(props.row) !== undefined);
const expandable = computed(() => canExpandSwarmRow(props.row));
const operable = computed(() => opensPanel.value || expandable.value);

const now = useSecondClock(() => props.row.retryAt !== undefined);
const stateText = computed(() => swarmRowStateText(t, locale.value, props.row, props.row.retryAt === undefined ? 0 : now.value));

function clipHint(text: string, keepEnd: boolean): string {
  if (text.length <= HINT_MAX_CHARS) return text;
  return keepEnd
    ? `…${text.slice(-(HINT_MAX_CHARS - 1)).trimStart()}`
    : `${text.slice(0, HINT_MAX_CHARS - 1).trimEnd()}…`;
}

const errorDetail = computed(() => {
  const detail = props.row.detail
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
  if (!detail) return props.row.activity;
  return clipHint(detail, !detail.startsWith(props.row.activity));
});

const stateHint = computed(() => {
  if (status.value === 'error') return errorDetail.value;
  if (status.value === 'ended') return t(props.swarmRunning ? 'tools.swarm.endedWhileAway' : 'tools.swarm.endedUnlisted');
  if (status.value !== 'suspended') return '';
  const { suspendedReason, attempt } = props.row;
  return [suspendedReason?.trim(), attempt === undefined ? undefined : t('tools.swarm.attempt', { n: attempt })].filter(Boolean).join('\n');
});

const description = computed(() => stateHint.value || (opensPanel.value ? t('tasks.openDetail') : undefined));
</script>

<template>
  <div class="sw-member">
    <component
      :is="operable ? 'button' : 'div'"
      class="sw-row"
      :type="operable ? 'button' : undefined"
      :aria-expanded="expandable ? open : undefined"
      :aria-description="description"
      :title="statusLabel"
      @click="emit('activate')"
    >
      <Tooltip :text="row.name">
        <span class="sw-name">{{ row.name }}</span>
      </Tooltip>
      <span class="sw-tail">
        <Tooltip v-if="status === 'error'" :text="errorDetail || statusLabel" :max-lines="20">
          <span
            class="sw-state sw-err"
            :tabindex="operable ? undefined : 0"
            :role="operable ? undefined : 'note'"
            :aria-label="operable ? undefined : errorDetail || statusLabel"
          >
            <Icon name="alert-triangle" size="sm" aria-hidden="true" />
            <span>{{ statusLabel }}</span>
          </span>
        </Tooltip>
        <Tooltip v-else-if="stateHint && icon" :text="stateHint" :max-lines="20">
          <span class="sw-state" :class="{ 'sw-paused': status === 'suspended' }">
            <Icon :name="icon" size="sm" aria-hidden="true" />
            <span>{{ stateText }}</span>
          </span>
        </Tooltip>
        <span v-else class="sw-state">
          <Icon v-if="icon" :name="icon" size="sm" aria-hidden="true" />
          <Spinner v-else class="sw-spin" size="sm" />
          <span>{{ stateText }}</span>
        </span>
        <span class="sw-idx">{{ String(row.number).padStart(2, '0') }}</span>
        <Icon
          class="sw-go"
          :class="{ 'sw-go-off': !operable, 'sw-go-open': expandable && open }"
          name="chevron-right"
          size="sm"
          aria-hidden="true"
        />
      </span>
    </component>
    <div v-if="expandable" v-show="open" class="sw-body">{{ row.detail }}</div>
  </div>
</template>

<style scoped>
.sw-member {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.sw-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  min-width: 0;
  padding: var(--space-1) var(--space-2);
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  text-align: left;
  font-family: var(--font-ui);
  font-size: var(--text-base);
  line-height: var(--leading-normal);
  cursor: pointer;
}
button.sw-row:hover {
  background: var(--color-hover);
}
div.sw-row {
  cursor: default;
}
.sw-row:focus-visible,
.sw-err:focus-visible {
  outline: none;
  border-radius: var(--radius-xs);
  box-shadow: var(--p-focus-ring);
}
.sw-name {
  display: block;
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--color-text);
  white-space: nowrap;
}
.sw-tail {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex: none;
}
.sw-state {
  display: inline-flex;
  align-items: center;
  flex: none;
  gap: var(--space-1);
  color: var(--color-text-faint);
  font-variant-numeric: tabular-nums;
}
.sw-err {
  color: var(--color-danger);
}
.sw-tail .sw-spin {
  color: var(--color-text-faint);
}
.sw-go-off {
  visibility: hidden;
}
.sw-go-open {
  transform: rotate(90deg);
}
.sw-idx {
  min-width: 20px;
  text-align: right;
  color: var(--color-text);
  font-variant-numeric: tabular-nums;
}
.sw-go {
  color: var(--color-text-faint);
  transition: transform var(--duration-base) var(--ease-out);
}
@media (prefers-reduced-motion: reduce) {
  .sw-go {
    transition: none;
  }
}

.sw-body {
  margin: 0 var(--space-2) var(--space-1);
  color: var(--color-text-muted);
  font-family: var(--font-mono);
  font-size: var(--content-font-size);
  line-height: 1.571;
  white-space: pre-wrap;
  word-break: break-word;
}
</style>
