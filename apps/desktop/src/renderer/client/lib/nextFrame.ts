const FALLBACK_MS = 50;

const waiting = new Set<() => void>();
let frame: number | null = null;
let fallback: ReturnType<typeof setTimeout> | null = null;

function cancelScheduled(): void {
  if (frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
  if (fallback !== null) clearTimeout(fallback);
  frame = null;
  fallback = null;
}

function run(): void {
  cancelScheduled();
  const callbacks = [...waiting];
  waiting.clear();
  for (const callback of callbacks) callback();
}

export function onNextFrame(callback: () => void): void {
  waiting.add(callback);
  if (fallback !== null) return;
  if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(run);
  fallback = setTimeout(run, FALLBACK_MS);
}

export function cancelNextFrame(callback: () => void): void {
  if (waiting.delete(callback) && waiting.size === 0) cancelScheduled();
}
