import { createWriteStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

import { WebSocket } from 'ws';

import { TestkitError } from '#/errors';

export interface HeapUsage {
  readonly usedMiB: number;
  readonly totalMiB: number;
  readonly externalMiB: number;
}

export interface MajorCollection {
  readonly at: number;
  readonly beforeMiB: number;
  readonly afterMiB: number;
  readonly ms: number;
}

export interface CpuProfileNode {
  readonly id: number;
  readonly callFrame: { readonly functionName: string; readonly url: string; readonly lineNumber: number };
  readonly children?: readonly number[];
}

export interface CpuProfile {
  readonly nodes: readonly CpuProfileNode[];
  readonly startTime: number;
  readonly endTime: number;
  readonly samples: readonly number[];
  readonly timeDeltas: readonly number[];
}

export interface FunctionTime {
  readonly name: string;
  readonly at: string;
  readonly selfMs: number;
  readonly selfPct: number;
  readonly totalPct: number;
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

export const INSPECTOR_PRELOAD = pathToFileURL(join(import.meta.dirname, 'observe-preload.ts'));
export const INSPECTOR_DIR_ENV = 'TESTKIT_INSPECTOR_DIR';

const MIB = 1024 * 1024;

export class ProcessInspector {
  private readonly socket: WebSocket;
  private readonly pending = new Map<number, Pending>();
  private readonly events = new Map<string, (params: Record<string, unknown>) => void>();
  private commands = 0;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on('message', (data) => this.receive((data as Buffer).toString('utf8')));
    socket.on('error', () => undefined);
    socket.once('close', () => {
      for (const { reject } of this.pending.values()) reject(new TestkitError('The inspected process closed its inspector'));
      this.pending.clear();
    });
  }

  static async attach(dir: string, pid: number): Promise<ProcessInspector> {
    const url = await readFile(join(dir, `inspector-${pid}.url`), 'utf8');
    const socket = new WebSocket(url, { perMessageDeflate: false, maxPayload: 0 });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    return new ProcessInspector(socket);
  }

  static async majorCollections(dir: string, pid: number): Promise<readonly MajorCollection[]> {
    const text = await readFile(join(dir, `collections-${pid}.jsonl`), 'utf8').catch(() => '');
    return text.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as MajorCollection);
  }

  async heap(): Promise<HeapUsage> {
    const usage = await this.command<{ usedSize: number; totalSize: number; embedderHeapUsedSize?: number; backingStorageSize?: number }>('Runtime.getHeapUsage');
    return { usedMiB: usage.usedSize / MIB, totalMiB: usage.totalSize / MIB, externalMiB: ((usage.backingStorageSize ?? 0) + (usage.embedderHeapUsedSize ?? 0)) / MIB };
  }

  async heapLimitMiB(): Promise<number> {
    const { result } = await this.command<{ result: { value: number } }>('Runtime.evaluate', { expression: "process.getBuiltinModule('v8').getHeapStatistics().heap_size_limit", returnByValue: true });
    return result.value / MIB;
  }

  async collectGarbage(): Promise<void> {
    await this.command('HeapProfiler.collectGarbage');
  }

  async startCpuProfile(intervalMicros = 1_000): Promise<void> {
    await this.command('Profiler.enable');
    await this.command('Profiler.setSamplingInterval', { interval: intervalMicros });
    await this.command('Profiler.start');
  }

  async stopCpuProfile(): Promise<CpuProfile> {
    const { profile } = await this.command<{ profile: CpuProfile }>('Profiler.stop');
    await this.command('Profiler.disable');
    return profile;
  }

  async heapSnapshot(path: string): Promise<void> {
    const file = createWriteStream(path);
    this.events.set('HeapProfiler.addHeapSnapshotChunk', ({ chunk }) => file.write(chunk as string));
    await this.command('HeapProfiler.takeHeapSnapshot', { reportProgress: false, captureNumericValue: false });
    this.events.delete('HeapProfiler.addHeapSnapshotChunk');
    file.end();
    await finished(file);
  }

  close(): void {
    this.socket.terminate();
  }

  private command<Result>(method: string, params: Readonly<Record<string, unknown>> = {}): Promise<Result> {
    if (this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new TestkitError(`The inspected process is gone, so ${method} cannot run`));
    const id = (this.commands += 1);
    return new Promise<Result>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  private receive(text: string): void {
    const message = JSON.parse(text) as { readonly id?: number; readonly method?: string; readonly params?: Record<string, unknown>; readonly result?: unknown; readonly error?: { readonly message: string } };
    if (message.method !== undefined) {
      this.events.get(message.method)?.(message.params ?? {});
      return;
    }
    const waiting = this.pending.get(message.id ?? 0);
    if (waiting === undefined) return;
    this.pending.delete(message.id ?? 0);
    if (message.error === undefined) waiting.resolve(message.result);
    else waiting.reject(new TestkitError(`The inspector refused a command: ${message.error.message}`));
  }
}

export function topFunctions(profile: CpuProfile, limit = 40): readonly FunctionTime[] {
  const parents = new Map<number, number>();
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  for (const node of profile.nodes) for (const child of node.children ?? []) parents.set(child, node.id);
  const nodeMicros = new Map<number, number>();
  for (const [index, id] of profile.samples.entries()) nodeMicros.set(id, (nodeMicros.get(id) ?? 0) + (profile.timeDeltas[index] ?? 0));
  const self = new Map<string, number>();
  const total = new Map<string, number>();
  let all = 0;
  for (const [id, micros] of nodeMicros) {
    const node = byId.get(id);
    if (node === undefined) continue;
    const key = frameKey(node);
    if (key.startsWith('(idle)')) continue;
    all += micros;
    self.set(key, (self.get(key) ?? 0) + micros);
    const counted = new Set<string>();
    for (let at: number | undefined = id; at !== undefined; at = parents.get(at)) {
      const frame = frameKey(byId.get(at)!);
      if (counted.has(frame)) continue;
      counted.add(frame);
      total.set(frame, (total.get(frame) ?? 0) + micros);
    }
  }
  return [...self.entries()]
    .toSorted(([, left], [, right]) => right - left)
    .slice(0, limit)
    .map(([key, micros]) => {
      const [name, at] = key.split('\0') as [string, string];
      return { name, at, selfMs: micros / 1_000, selfPct: (100 * micros) / all, totalPct: (100 * (total.get(key) ?? 0)) / all };
    });
}

function frameKey({ callFrame }: CpuProfileNode): string {
  const file = callFrame.url === '' ? '' : `${callFrame.url.slice(callFrame.url.lastIndexOf('/') + 1)}:${callFrame.lineNumber + 1}`;
  return `${callFrame.functionName || '(anonymous)'}\0${file}`;
}
