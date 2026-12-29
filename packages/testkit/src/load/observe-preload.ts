import { appendFileSync, writeFileSync } from 'node:fs';
import inspector from 'node:inspector';
import { join } from 'node:path';
import { GCProfiler } from 'node:v8';
import { isMainThread } from 'node:worker_threads';

const FLUSH_MS = 1_000;
const MIB = 1024 * 1024;

const dir = process.env['TESTKIT_INSPECTOR_DIR'];
if (isMainThread && dir !== undefined && dir !== '') {
  inspector.open(0, '127.0.0.1');
  writeFileSync(join(dir, `inspector-${process.pid}.url`), inspector.url() ?? '');
  watchCollections(join(dir, `collections-${process.pid}.jsonl`));
}

function watchCollections(log: string): void {
  let profiler = new GCProfiler();
  profiler.start();
  setInterval(() => {
    const at = Date.now();
    const statistics = profiler.stop()?.statistics ?? [];
    profiler = new GCProfiler();
    profiler.start();
    const major = statistics.filter(({ gcType }) => gcType.includes('MarkSweep') || gcType.includes('MarkCompact'));
    const lines = major.map(({ beforeGC, afterGC, cost }) => ({ at, beforeMiB: beforeGC.heapStatistics.usedHeapSize / MIB, afterMiB: afterGC.heapStatistics.usedHeapSize / MIB, ms: cost / 1_000 }));
    if (lines.length > 0) appendFileSync(log, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  }, FLUSH_MS).unref();
}
