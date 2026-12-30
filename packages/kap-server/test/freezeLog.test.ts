import type { EventLoopFreeze, SystemPressure } from '@moonshot-ai/agent-core-v2';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { FreezeLog } from '../src/services/freezeLog';

const PRESSURE: SystemPressure = { cpus: 128, load: 900, availableMemoryMb: 4000, cpuWaitPercent: 99, memoryWaitPercent: 0, diskWaitPercent: undefined };
const freeze = (parts: Partial<EventLoopFreeze>): EventLoopFreeze => ({ ms: 600, workMs: 0, cpuWaitMs: 0, blockedMs: 0, garbageCollectionMs: 0, ...parts });

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function open() {
  const lines: unknown[] = [];
  let tell: (freeze: EventLoopFreeze) => void = () => {};
  const watching = { dispose: vi.fn() };
  const log = new FreezeLog({
    log: { warn: (message, fields) => lines.push([message, fields]) },
    watch: (_longerThanMs, listener) => {
      tell = listener;
      return watching;
    },
    readPressure: () => PRESSURE,
  });
  log.start();
  return { log, lines, watching, freeze: (parts: Partial<EventLoopFreeze>) => tell(freeze(parts)) };
}

it('says at once how long the server was frozen, what kept it and how busy the machine was', () => {
  const { lines, freeze: freezes } = open();
  freezes({ ms: 3210.4, workMs: 200.2, cpuWaitMs: 2900, blockedMs: 10, garbageCollectionMs: 100 });
  expect(lines).toEqual([['the server did not respond for a while', {
    mostly: 'cpu_wait', longest_ms: 3210, freezes: 1, own_work_ms: 200, cpu_wait_ms: 2900, blocked_ms: 10, garbage_collection_ms: 100,
    cpus: 128, load: 900, available_memory_mb: 4000, machine_cpu_wait_percent: 99, machine_memory_wait_percent: 0, machine_disk_wait_percent: undefined,
  }]]);
});

it('sums up what follows within ten seconds in one line', () => {
  const { log, lines, freeze: freezes, watching } = open();
  freezes({ workMs: 600 });
  for (let count = 0; count < 5; count += 1) freezes({ ms: 700 + count, blockedMs: 650, workMs: 50 });
  expect(lines).toHaveLength(1);
  vi.advanceTimersByTime(10_000);
  expect(lines).toHaveLength(2);
  expect(lines[1]).toEqual([expect.any(String), expect.objectContaining({ mostly: 'blocked', longest_ms: 704, freezes: 5, blocked_ms: 3250, own_work_ms: 250 })]);
  vi.advanceTimersByTime(60_000);
  expect(lines).toHaveLength(2);
  freezes({ garbageCollectionMs: 600 });
  expect(lines[2]).toEqual([expect.any(String), expect.objectContaining({ mostly: 'garbage_collection', freezes: 1 })]);
  log.dispose();
  expect([watching.dispose.mock.calls.length, vi.getTimerCount()]).toEqual([1, 0]);
});

it('names its own work where the system does not tell more', () => {
  const { lines, freeze: freezes } = open();
  freezes({ workMs: 600, cpuWaitMs: undefined, blockedMs: undefined });
  expect(lines[0]).toEqual([expect.any(String), expect.objectContaining({ mostly: 'own_work', cpu_wait_ms: 0, blocked_ms: 0 })]);
});

it('can be disposed when the server never got to start it', () => {
  new FreezeLog({ log: { warn: () => {} } }).dispose();
  expect(vi.getTimerCount()).toBe(0);
});
