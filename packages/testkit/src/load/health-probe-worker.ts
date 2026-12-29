import { Agent, get } from 'node:http';
import { parentPort, workerData } from 'node:worker_threads';

import type { HealthProbeSpec, HealthSample } from '#/load/health-probe';

const { url, intervalMs, giveUpMs } = workerData as HealthProbeSpec;
const agent = new Agent({ keepAlive: true });
const samples: HealthSample[] = [];
const epoch = (at: number): number => performance.timeOrigin + at;

function probe(late: number): void {
  const started = performance.now();
  let settled = false;
  const finish = (ok: boolean): void => {
    if (settled) return;
    settled = true;
    samples.push({ at: epoch(started), ms: performance.now() - started, ok, late });
  };
  const request = get(url, { agent }, (response) => {
    response.resume();
    response.once('end', () => finish(response.statusCode === 200));
    response.once('error', () => finish(false));
  });
  request.once('error', () => finish(false));
  request.setTimeout(giveUpMs, () => request.destroy());
}

let due = performance.now();
const timer = setInterval(() => {
  const at = performance.now();
  const late = at - due;
  due = at + intervalMs;
  probe(Math.max(0, late));
}, intervalMs);

parentPort!.on('message', (message: 'take' | 'stop') => {
  if (message === 'stop') {
    clearInterval(timer);
    agent.destroy();
    parentPort!.close();
    return;
  }
  parentPort!.postMessage(samples.splice(0));
});
