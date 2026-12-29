import { onBeforeUnmount, onMounted, readonly, ref, watch, type Ref } from 'vue';

const now = ref(Date.now());
let holders = 0;
let timer: ReturnType<typeof setInterval> | undefined;

function hold(): void {
  holders += 1;
  if (holders > 1) return;
  now.value = Date.now();
  timer = setInterval(() => {
    if (document.visibilityState !== 'hidden') now.value = Date.now();
  }, 1000);
}

function release(): void {
  holders -= 1;
  if (holders === 0) clearInterval(timer);
}

export function useSecondClock(needed: () => boolean): Readonly<Ref<number>> {
  if (holders === 0) now.value = Date.now();
  let holding = false;
  const follow = (next: boolean): void => {
    if (next === holding) return;
    holding = next;
    if (next) hold();
    else release();
  };
  onMounted(() => {
    watch(needed, follow, { immediate: true });
  });
  onBeforeUnmount(() => follow(false));
  return readonly(now);
}
