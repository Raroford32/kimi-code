import { once } from 'node:events';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

export interface HealthProbeSpec {
  readonly url: string;
  readonly intervalMs: number;
  readonly giveUpMs: number;
}

export interface HealthSample {
  readonly at: number;
  readonly ms: number;
  readonly ok: boolean;
  readonly late: number;
}

export interface LatencySummary {
  readonly probes: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
  readonly timeouts: number;
  readonly failures: number;
  readonly proberLateP99: number;
}

export const HEALTH_TIMEOUT_MS = 800;

const ENTRY = join(import.meta.dirname, 'health-probe-worker.ts');

export class HealthProbe {
  private readonly worker: Worker;

  constructor(origin: string, intervalMs = 100) {
    const spec: HealthProbeSpec = { url: `${origin}/api/v1/healthz`, intervalMs, giveUpMs: 120_000 };
    this.worker = new Worker(ENTRY, { workerData: spec, execArgv: [] });
  }

  async take(): Promise<readonly HealthSample[]> {
    const answer = once(this.worker, 'message') as Promise<[readonly HealthSample[]]>;
    this.worker.postMessage('take');
    return (await answer)[0];
  }

  async stop(): Promise<void> {
    const exited = once(this.worker, 'exit');
    this.worker.postMessage('stop');
    await exited;
  }
}

export function latencySummary(samples: readonly HealthSample[]): LatencySummary {
  const answered = samples.filter((sample) => sample.ok).map((sample) => sample.ms);
  return {
    probes: samples.length,
    p50: percentile(answered, 0.5),
    p95: percentile(answered, 0.95),
    p99: percentile(answered, 0.99),
    max: percentile(answered, 1),
    timeouts: samples.filter((sample) => sample.ok && sample.ms > HEALTH_TIMEOUT_MS).length,
    failures: samples.filter((sample) => !sample.ok).length,
    proberLateP99: percentile(samples.map((sample) => sample.late), 0.99),
  };
}

export function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))]!;
}
