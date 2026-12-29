import { totalmem } from 'node:os';

import { cgroupMemoryLimit } from '@moonshot-ai/agent-core-v2/os/backends/node-local/cgroup';

export const SERVER_MAX_HEAP_ENV = 'KIMI_CODE_SERVER_MAX_HEAP_MB';

export const BYTES_PER_MB = 1024 * 1024;

const HEAP_SHARE_OF_MEMORY = 0.5;
const HEAP_FLAG = String.raw`"?--max[-_](?:old[-_]space[-_]size(?:[-_]percentage)?|heap[-_]size)=\S+`;
const HEAP_FLAG_ARGUMENT = new RegExp(`^${HEAP_FLAG}$`);
const HEAP_FLAG_IN_NODE_OPTIONS = new RegExp(String.raw`(?:^|\s+)${HEAP_FLAG}`, 'g');

export interface NodeFlags {
  readonly execArgv: readonly string[];
  readonly nodeOptions: string;
}

export function serverMemoryBytes(): number {
  return Math.min(totalmem(), process.constrainedMemory() || Number.POSITIVE_INFINITY, cgroupMemoryLimit());
}

export function withServerHeapLimit(flags: NodeFlags, setting: string | undefined, memoryBytes: number): NodeFlags {
  const configuredMb = parseHeapSetting(setting);
  const execArgv = flags.execArgv.filter((flag) => !HEAP_FLAG_ARGUMENT.test(flag));
  const nodeOptions = flags.nodeOptions.replaceAll(HEAP_FLAG_IN_NODE_OPTIONS, '').trim();
  const alreadyLimited = execArgv.length < flags.execArgv.length || nodeOptions !== flags.nodeOptions.trim();
  if (configuredMb === 0 || (configuredMb === undefined && alreadyLimited)) return flags;
  const limitMb = configuredMb ?? Math.floor((memoryBytes * HEAP_SHARE_OF_MEMORY) / BYTES_PER_MB);
  return { execArgv, nodeOptions: `${nodeOptions} --max-old-space-size=${limitMb}`.trim() };
}

function parseHeapSetting(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const limitMb = Number(raw);
  if (!Number.isInteger(limitMb) || limitMb < 0) {
    throw new Error(`${SERVER_MAX_HEAP_ENV} must be a non-negative integer, got ${JSON.stringify(raw)}.`);
  }
  return limitMb;
}
