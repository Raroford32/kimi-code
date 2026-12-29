import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';

import { formatEntry } from '@moonshot-ai/agent-core-v2/_base/log/formatter';
import { cgroupDirectories, readOptionalFile } from '@moonshot-ai/agent-core-v2/os/backends/node-local/cgroup';

import { getDataDir } from '#/utils/paths';

import { BYTES_PER_MB, SERVER_MAX_HEAP_ENV } from './heap-limit';

const SWARM_CONCURRENCY_ENV = 'KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY';
const LARGER_HEAP_FACTOR = 1.5;
const LARGEST_HEAP_SHARE_OF_MEMORY = 0.8;

export type ServerStop =
  | { readonly reason: 'heap_limit'; readonly heapUsedMb: number; readonly heapLimitMb: number }
  | { readonly reason: 'system_out_of_memory'; readonly serverMb: number | undefined }
  | { readonly reason: 'killed' }
  | { readonly reason: 'crashed'; readonly signal: NodeJS.Signals };

export interface HeapReport {
  readonly heapUsedMb: number;
  readonly heapLimitMb: number;
}

export function takeHeapReport(path: string): HeapReport | undefined {
  const text = readOptionalFile(path);
  rmSync(path, { force: true });
  if (text === undefined) return undefined;
  try {
    const { header, javascriptHeap } = JSON.parse(text) as {
      readonly header: { readonly trigger: string };
      readonly javascriptHeap: { readonly usedMemory: number; readonly memoryLimit: number };
    };
    if (header.trigger !== 'OOMError') return undefined;
    return {
      heapUsedMb: Math.round(javascriptHeap.usedMemory / BYTES_PER_MB),
      heapLimitMb: Math.round(javascriptHeap.memoryLimit / BYTES_PER_MB),
    };
  } catch {
    return undefined;
  }
}

export function readOutOfMemoryKills(): number {
  const [own] = cgroupDirectories();
  const events = own === undefined ? undefined : readOptionalFile(posix.join(own, 'memory.events'));
  const kills = /^oom_kill (\d+)$/m.exec(events ?? readOptionalFile('/proc/vmstat') ?? '')?.[1];
  return Number(kills ?? 0);
}

export function readResidentMb(pid: number): number | undefined {
  const kib = /^VmRSS:\s+(\d+) kB$/m.exec(readOptionalFile(`/proc/${pid}/status`) ?? '')?.[1];
  return kib === undefined ? undefined : Math.round(Number(kib) / 1024);
}

export function describeServerStop(stop: ServerStop, memoryBytes: number): string[] {
  switch (stop.reason) {
    case 'heap_limit':
      return [
        `Kimi server stopped: it ran out of memory. It reached its limit of ${stop.heapLimitMb} MB.`,
        adviceForHeap(stop.heapLimitMb, memoryBytes),
      ];
    case 'system_out_of_memory':
      return [
        `Kimi server stopped: this machine ran out of memory, so the system ended the server${stop.serverMb === undefined ? '' : `, which was using ${stop.serverMb} MB`}.`,
        `Close other programs, or run fewer subagents at once by setting ${SWARM_CONCURRENCY_ENV}.`,
      ];
    case 'killed':
      return ['Kimi server stopped: another program ended it (SIGKILL).'];
    case 'crashed':
      return [`Kimi server stopped: it crashed (${stop.signal}).`];
    default: {
      const unhandled: never = stop;
      return unhandled;
    }
  }
}

function adviceForHeap(limitMb: number, memoryBytes: number): string {
  const larger = Math.floor(limitMb * LARGER_HEAP_FACTOR);
  if (larger * BYTES_PER_MB > memoryBytes * LARGEST_HEAP_SHARE_OF_MEMORY) {
    return `This machine has no memory for a higher limit. Run fewer subagents at once by setting ${SWARM_CONCURRENCY_ENV}.`;
  }
  return `To give it more memory, set a higher limit: ${SERVER_MAX_HEAP_ENV}=${larger} kimi web`;
}

export function serverLogPath(): string {
  return join(getDataDir(), 'logs', 'kimi-code.log');
}

export function logServerStop(stop: ServerStop, context: { readonly pid: number; readonly uptimeS: number }): boolean {
  if (process.env['KIMI_LOG_LEVEL']?.trim().toLowerCase() === 'off') return false;
  const { text } = formatEntry({ t: Date.now(), level: 'error', msg: 'kimi server stopped unexpectedly', ctx: { ...stop, ...context } });
  try {
    mkdirSync(dirname(serverLogPath()), { recursive: true });
    appendFileSync(serverLogPath(), `${text}\n`);
    return true;
  } catch {
    return false;
  }
}
