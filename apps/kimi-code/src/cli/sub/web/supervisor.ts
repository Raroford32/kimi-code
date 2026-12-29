import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';
import { isSea } from 'node:sea';

import { readOutOfMemoryKills } from '@moonshot-ai/agent-core-v2/_base/utils/processMemory';

import { KIMI_CODE_SUPERVISED_SERVER_ENV } from '#/constant/names';
import { getDataDir } from '#/utils/paths';

import { SERVER_MAX_HEAP_ENV, serverMemoryBytes, withServerHeapLimit } from './heap-limit';
import {
  describeServerStop,
  logServerStop,
  readResidentMb,
  serverLogPath,
  takeHeapReport,
  type ServerStop,
} from './server-stop';

const SERVER_COMMANDS = new Set(['web', 'server', 'rc', 'remote']);
const NOT_A_SERVER = new Set(['rotate-token', 'ensure-daemon', 'kill', 'help', '--help', '-h']);
export const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const MEMORY_SAMPLE_INTERVAL_MS = 5_000;

export type StopSignal = (typeof STOP_SIGNALS)[number];

interface ChangedEnv {
  readonly NODE_OPTIONS: string | null;
}

export interface SupervisedServerHandlers {
  onSignal(signal: StopSignal): void;
  onSupervisorGone(): void;
}

let supervision: 'unknown' | 'missing' | 'active' = 'unknown';

export function superviseServerCommand(startApp: () => void): void {
  if (process.env[KIMI_CODE_SUPERVISED_SERVER_ENV] !== undefined) {
    startApp();
  } else if (isServerArgv(process.argv)) {
    superviseServer(startApp);
  } else {
    supervision = 'missing';
    startApp();
  }
}

export function lacksSupervisor(): boolean {
  return supervision === 'missing';
}

function isServerArgv(argv: readonly string[]): boolean {
  const [command, first] = argv.slice(2);
  return command !== undefined && SERVER_COMMANDS.has(command) && (first === undefined || !NOT_A_SERVER.has(first));
}

export function restoreServerEnv(): void {
  const raw = process.env[KIMI_CODE_SUPERVISED_SERVER_ENV];
  if (raw === undefined) return;
  supervision = 'active';
  delete process.env[KIMI_CODE_SUPERVISED_SERVER_ENV];
  for (const [name, value] of Object.entries(JSON.parse(raw) as ChangedEnv)) {
    if (value === null) delete process.env[name];
    else process.env[name] = value as string;
  }
}

export function isSupervisedServer(): boolean {
  return supervision === 'active';
}

export function followSupervisor(handlers: SupervisedServerHandlers): void {
  if (!isSupervisedServer()) return;
  if (!process.connected) {
    handlers.onSupervisorGone();
    return;
  }
  process.on('message', (message) => {
    const signal = STOP_SIGNALS.find((candidate) => candidate === message);
    if (signal !== undefined) handlers.onSignal(signal);
  });
  process.on('disconnect', () => handlers.onSupervisorGone());
  process.channel?.unref();
  process.send?.('handles-signals');
}

export function superviseServer(startHere: () => void): void {
  const heapReport = join(getDataDir(), 'server', `out-of-memory-${process.pid}.json`);
  let child: ChildProcess;
  try {
    child = spawnServer(heapReport);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
  const { pid } = child;
  if (pid === undefined) {
    child.once('error', startHere);
    return;
  }
  child.on('error', () => {});
  forwardStopSignals(child);
  const memory = watchMemory(pid);
  child.once('exit', (code, signal) => {
    const stop = whyServerStopped(signal, heapReport, memory);
    if (stop !== undefined) reportServerStop(stop, pid);
    exitLike(code, signal);
  });
}

function spawnServer(heapReport: string): ChildProcess {
  const flags = withServerHeapLimit(
    { execArgv: isSea() ? [] : process.execArgv, nodeOptions: process.env['NODE_OPTIONS'] ?? '' },
    process.env[SERVER_MAX_HEAP_ENV],
    serverMemoryBytes(),
  );
  const changed: ChangedEnv = { NODE_OPTIONS: process.env['NODE_OPTIONS'] ?? null };
  const args = isSea() ? process.argv.slice(2) : [...flags.execArgv, ...process.argv.slice(1)];
  return spawn(process.execPath, args, {
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    env: {
      ...process.env,
      NODE_OPTIONS: withHeapReport(flags.nodeOptions, flags.execArgv, heapReport),
      [KIMI_CODE_SUPERVISED_SERVER_ENV]: JSON.stringify(changed),
    },
  });
}

function withHeapReport(nodeOptions: string, execArgv: readonly string[], heapReport: string): string {
  if ([nodeOptions, ...execArgv].some((flags) => flags.includes('--report-'))) return nodeOptions;
  const directory = join(getDataDir(), 'server');
  mkdirSync(directory, { recursive: true });
  return [
    nodeOptions,
    '--report-on-fatalerror',
    '--report-compact',
    '--report-exclude-env',
    '--report-exclude-network',
    `--report-directory=${JSON.stringify(directory)}`,
    `--report-filename=${heapReport.slice(directory.length + 1)}`,
  ].join(' ').trim();
}

function forwardStopSignals(child: ChildProcess): void {
  let handlesSignals = false;
  child.on('message', () => {
    handlesSignals = true;
  });
  for (const signal of STOP_SIGNALS) {
    process.on(signal, () => {
      if (handlesSignals && child.connected) child.send(signal);
      else child.kill(signal);
    });
  }
}

interface MemoryWatch {
  readonly serverMb: () => number | undefined;
  readonly wasKilledForMemory: () => boolean;
}

function watchMemory(pid: number): MemoryWatch {
  let kills = readOutOfMemoryKills();
  let serverMb: number | undefined;
  setInterval(() => {
    kills = readOutOfMemoryKills();
    serverMb = readResidentMb(pid) ?? serverMb;
  }, MEMORY_SAMPLE_INTERVAL_MS).unref();
  return { serverMb: () => serverMb, wasKilledForMemory: () => readOutOfMemoryKills() > kills };
}

function whyServerStopped(signal: NodeJS.Signals | null, heapReport: string, memory: MemoryWatch): ServerStop | undefined {
  const heap = takeHeapReport(heapReport);
  if (heap !== undefined) return { reason: 'heap_limit', ...heap };
  if (signal === null || STOP_SIGNALS.some((stopSignal) => stopSignal === signal)) return undefined;
  if (signal !== 'SIGKILL') return { reason: 'crashed', signal };
  return memory.wasKilledForMemory() ? { reason: 'system_out_of_memory', serverMb: memory.serverMb() } : { reason: 'killed' };
}

function reportServerStop(stop: ServerStop, pid: number): void {
  const logged = logServerStop(stop, { pid, uptimeS: Math.round(process.uptime()) });
  const lines = [
    ...describeServerStop(stop, serverMemoryBytes()),
    'Your sessions are saved. Start the server again to continue them.',
    ...(logged ? [`Log: ${serverLogPath()}`] : []),
  ];
  process.stderr.write(`\n${lines.join('\n')}\n`);
}

function exitLike(code: number | null, signal: NodeJS.Signals | null): void {
  if (code !== null) process.exit(code);
  const stopSignal = STOP_SIGNALS.find((candidate) => candidate === signal);
  if (stopSignal === undefined) process.exit(128 + (signal === null ? 0 : constants.signals[signal]));
  process.removeAllListeners(stopSignal);
  process.kill(process.pid, stopSignal);
}
