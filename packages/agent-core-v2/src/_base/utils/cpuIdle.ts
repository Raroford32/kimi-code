import { readFileSync } from 'node:fs';

const MS_PER_TICK = 10;

type ReadFile = (path: string) => string | undefined;

/**
 * For how long these CPUs have had nothing to run, all together. A CPU that waits for a disk could run something else
 * meanwhile. Undefined where the system does not tell, which is everywhere but on Linux.
 */
export function readIdleMs(cpus: Iterable<number>, read: ReadFile = readText): number | undefined {
  const stat = read('/proc/stat');
  if (stat === undefined) return undefined;
  const asked = new Set(cpus);
  let ticks = 0;
  for (const [, cpu, idle, waiting] of stat.matchAll(/^cpu(\d+) \d+ \d+ \d+ (\d+) (\d+)/gm)) {
    if (asked.has(Number(cpu))) ticks += Number(idle) + Number(waiting);
  }
  return ticks * MS_PER_TICK;
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}
