import { execFileSync } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';

import { kimiCliCommand, repoPath } from '@moonshot-ai/testkit/fixtures';
import { runSwarmLoad, STANDARD_MEMBER, topFunctions, type SwarmLoad, type SwarmLoadResult } from '@moonshot-ai/testkit/load';

const MINUTE = 60_000;
const PROVIDERS = ['kimi', 'openai', 'openai_responses', 'anthropic', 'google-genai'] as const;
const SLICE_MS = 20_000;
const LONG_HISTORY = { work: 'reading', toolSteps: 44, firstTokenMs: 3_000, deltasPerStep: 50, command: { lines: 55, lineBytes: 200, intervalMs: 5 } } as const;
const QUICK_MODEL = { work: 'reading', toolSteps: 12, firstTokenMs: 200, deltaIntervalMs: 5, command: { lines: 20, lineBytes: 200, intervalMs: 5 } } as const;
const EVERY_MEMBER_LOGS = { ...STANDARD_MEMBER.log, every: 1, intervalMs: 2.6 };

const LOADS: Readonly<Record<string, SwarmLoad>> = {
  '32': { members: 32 },
  '127': { members: 127 },
  '256': { members: 256 },
  '512': { members: 512 },
  '1000': { members: 1_000 },
  quick: { members: 127, member: QUICK_MODEL },
  'quick-long': { members: 127, member: { ...QUICK_MODEL, toolSteps: 44, deltasPerStep: 50 } },
  project: { members: 127, member: { work: 'project', toolSteps: 12, firstTokenMs: 6_500, compile: { cpuSeconds: 0.5, memoryMiB: 60 } } },
  capped: { members: 127, maxStreams: 30, member: { work: 'project', toolSteps: 6, firstTokenMs: 6_500, compile: { cpuSeconds: 0.5, memoryMiB: 60 } } },
  queued: { members: 127, worksOnAtOnce: 16, member: { toolSteps: 1, firstTokenMs: 39_000 } },
  strict: { members: 127, strictWindow: 65_536, member: { toolSteps: 1 } },
  outage: { members: 127, interruption: { type: 'outage', afterReports: 0.1, forMs: 5 * MINUTE } },
  rounds: { members: 127, rounds: [127, 127, 127, 127] },
  steps: { members: 127, rounds: Array.from({ length: 30 }, () => 127), member: { toolSteps: 3, firstTokenMs: 300, deltasPerStep: 20 }, limitMs: 60 * MINUTE },
  resume: { members: 48, resumes: 2 },
  'parent-failure': { members: 40, interruption: { type: 'cancel-goal', afterReports: 0.3 } },
  cancel: { members: 40, interruption: { type: 'cancel', afterReports: 0.3 } },
  'rate-limit': { members: 40, interruption: { type: 'rate-limit', afterLaunches: 0.5, forMs: 3 * MINUTE }, limitMs: 20 * MINUTE },
  reconnect: { members: 40, interruption: { type: 'reconnect', afterReports: 0.1, awayMs: 4_000 } },
  'memory-2g': { members: 127, memoryMiB: 2_048 },
  logs: { members: 127, member: { log: EVERY_MEMBER_LOGS }, limitMs: 15 * MINUTE },
  'logs-2g': { members: 127, member: { log: EVERY_MEMBER_LOGS }, memoryMiB: 2_048, limitMs: 15 * MINUTE },
  histories: { members: 127, member: LONG_HISTORY },
  compilers: { members: 127, member: { work: 'compiling', toolSteps: 6, deltasPerStep: 50 }, memoryMiB: 4_096 },
  'compilers-1000': { members: 1_000, member: { work: 'compiling', toolSteps: 2, deltasPerStep: 50 }, memoryMiB: 8_192, limitMs: 60 * MINUTE },
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string' },
    entry: { type: 'string' },
    label: { type: 'string', default: 'current' },
    env: { type: 'string', multiple: true, default: [] },
    members: { type: 'string' },
    provider: { type: 'string' },
    'cpu-slices': { type: 'boolean', default: false },
    'cpu-profile': { type: 'boolean', default: false },
    'heap-snapshot': { type: 'boolean', default: false },
    'keep-data': { type: 'boolean', default: false },
    compare: { type: 'boolean', default: false },
  },
});

async function measure(names: readonly string[]): Promise<void> {
  const unknown = names.filter((name) => LOADS[name] === undefined);
  if (unknown.length > 0) throw new Error(`Unknown load ${unknown.join(', ')}; choose from ${Object.keys(LOADS).join(', ')}`);
  const provider = PROVIDERS.find((type) => type === values.provider);
  if (values.provider !== undefined && provider === undefined) throw new Error(`Unknown provider ${values.provider}; choose from ${PROVIDERS.join(', ')}`);
  const out = resolve(values.out ?? repoPath('.tmp', 'swarm-load', values.label));
  await mkdir(out, { recursive: true });
  const command = values.entry === undefined ? kimiCliCommand('dist') : { entry: resolve(values.entry) };
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoPath(), encoding: 'utf8' }).trim();
  const stop = new AbortController();
  process.on('SIGINT', () => stop.abort());
  process.on('SIGTERM', () => stop.abort());
  for (const load of names) {
    const members = values.members === undefined ? LOADS[load]!.members : Number(values.members);
    const name = [load, ...(members === LOADS[load]!.members ? [] : [members]), ...(provider === undefined ? [] : [provider])].join('-');
    const { result, series, results, cpuProfile } = await runSwarmLoad({
      name,
      load: { ...LOADS[load]!, provider, members, rounds: LOADS[load]!.rounds?.map((round) => (values.members === undefined ? round : members)) },
      command,
      env: { KIMI_CODE_AGENT_SWARM_MAX_SUBAGENTS: String(members), ...Object.fromEntries(values.env.map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)])) },
      cpuProfile: values['cpu-profile'],
      cpuProfileSlices: values['cpu-slices'] ? { everyMs: SLICE_MS, save: (slice) => writeFile(join(out, `${name}.cpu-${slice.index}.json.gz`), gzipSync(JSON.stringify(slice))) } : undefined,
      heapSnapshots: values['heap-snapshot'] ? { dir: out, atLaunches: members } : undefined,
      keepDataIn: values['keep-data'] ? join(out, `${name}.data`) : undefined,
      onProgress: (line) => process.stderr.write(`${line}\n`),
      signal: stop.signal,
    });
    if (result.ending === 'stopped') {
      process.stderr.write(`${name} was stopped, so there is no result\n`);
      process.exit(130);
    }
    await writeFile(join(out, `${name}.json`), `${JSON.stringify({ label: values.label, commit, measuredAt: new Date().toISOString(), ...result }, null, 2)}\n`);
    await writeFile(join(out, `${name}.series.json.gz`), gzipSync(JSON.stringify({ ...series, results })));
    if (cpuProfile !== undefined) {
      await writeFile(join(out, `${name}.cpuprofile.gz`), gzipSync(JSON.stringify(cpuProfile)));
      await writeFile(join(out, `${name}.functions.json`), `${JSON.stringify(topFunctions(cpuProfile, 60), null, 1)}\n`);
    }
    process.stdout.write(`${table(new Map([[name, result]]))}\n`);
  }
}

async function resultsIn(directory: string): Promise<ReadonlyMap<string, SwarmLoadResult>> {
  const files = (await readdir(directory)).filter((file) => file.endsWith('.json') && !file.endsWith('.functions.json'));
  const results = await Promise.all(files.map(async (file) => JSON.parse(await readFile(join(directory, file), 'utf8')) as SwarmLoadResult));
  return new Map(results.map((result) => [result.name, result]));
}

function table(before: ReadonlyMap<string, SwarmLoadResult>, after?: ReadonlyMap<string, SwarmLoadResult>): string {
  const names = [...new Set([...Object.keys(LOADS), ...before.keys(), ...(after?.keys() ?? [])])].filter((name) => before.has(name) || after?.has(name) === true);
  return names
    .map((name) => {
      const left = before.get(name);
      const right = after?.get(name);
      const rows = METRICS.map(([label, read]) => [label, left === undefined ? '-' : shown(read(left)), ...(after === undefined ? [] : [right === undefined ? '-' : shown(read(right))])]);
      const widths = [0, 1, 2].map((column) => Math.max(0, ...rows.map((row) => row[column]?.length ?? 0)));
      return [`== ${name}`, ...rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column]!)).join('  ').trimEnd())].join('\n');
    })
    .join('\n\n');
}

type Shown = string | number | undefined;

const last = (result: SwarmLoadResult) => result.rounds.at(-1);

const METRICS: readonly (readonly [string, (result: SwarmLoadResult) => Shown])[] = [
  ['ending', (result) => result.ending],
  ['total s', (result) => result.totalMs / 1_000],
  ['health idle p50 ms', (result) => result.health.idle.p50],
  ['health p50 ms', (result) => result.health.load.p50],
  ['health p95 ms', (result) => result.health.load.p95],
  ['health p99 ms', (result) => result.health.load.p99],
  ['health max ms', (result) => result.health.load.max],
  ['health over 800 ms', (result) => `${result.health.load.timeouts} of ${result.health.load.probes}`],
  ['health failed', (result) => result.health.load.failures],
  ['RSS start MiB', (result) => result.memory.rssStartMiB],
  ['RSS peak MiB', (result) => result.memory.rssPeakMiB],
  ['heap start MiB', (result) => result.memory.heapStartMiB],
  ['heap peak MiB', (result) => result.memory.heapPeakMiB],
  ['heap after collection MiB', (result) => result.memory.heapAfterCollectionMiB],
  ['heap limit MiB', (result) => result.memory.heapLimitMiB],
  ['live heap peak MiB (own major collections)', (result) => result.memory.liveHeapPeakMiB],
  ['live heap at full context MiB', (result) => result.memory.atFullContext?.liveMiB],
  ['killed by the kernel', (result) => killed(result)],
  ['CPU process %', (result) => result.cpu.processPct],
  ['CPU main thread %', (result) => result.cpu.mainThreadPct],
  ['CPU main thread peak %', (result) => result.cpu.mainThreadPeakPct],
  ['open files peak', (result) => result.openFiles.peak],
  ['open files end', (result) => result.openFiles.end],
  ['child processes peak', (result) => result.processes.peak],
  ['left after shutdown', (result) => result.processes.leftAfterShutdown.length],
  ['first launch s', (result) => (result.rounds[0]?.firstLaunchMs ?? 0) / 1_000],
  ['last launch s', (result) => (last(result)?.lastLaunchMs ?? 0) / 1_000],
  ['completions per minute', (result) => last(result)?.completionsPerMinute],
  ['requests open at most', (result) => result.model.peakStreams],
  ['requests sent twice', (result) => last(result)?.account.model.sentAgain],
  ['requests refused for their output limit', (result) => result.model.refusedLimits],
  ['longest wait for a first token s', (result) => result.model.longestWaitMs / 1_000],
  ['output limits', (result) => Object.entries({ ...result.model.outputLimits }).map(([limit, requests]) => `${requests}x ${limit}`).join(', ')],
  ['peak active members', (result) => Math.max(0, ...result.rounds.map((round) => round.peakActive))],
  ['reported (last round)', (result) => counted(result, (account) => account.model.reported)],
  ['parent sees rows', (result) => counted(result, (account) => account.result?.rows ?? 0)],
  ['parent sees whole reports', (result) => counted(result, (account) => account.result?.wholeReports ?? 0)],
  ['page rows from task frames', (result) => counted(result, (account) => account.page.rows)],
  ['page rows from the ended call', (result) => counted(result, (account) => account.page.resultRows ?? 0)],
  ['page rows still running', (result) => last(result)?.account.page.running],
  ['task frames: suspensions', (result) => last(result)?.account.frames.suspensions],
  ['progress updates', (result) => last(result)?.account.progress.updates],
  ['page frame lag p99 ms', (result) => result.clients.page.lagMs.p99],
  ['page received MiB', (result) => result.clients.page.receivedMiB],
  ['slow client received MiB', (result) => result.clients.slow.receivedMiB],
  ['slow client lag max ms', (result) => result.clients.slow.lagMs.max],
];

function killed(result: SwarmLoadResult): string {
  const { events = {}, kills = [] } = result.memory.cgroup ?? {};
  const server = result.ending === 'server-exited' && kills.some(({ command }) => command === result.serverName);
  const commands = (events['oom_kill'] ?? 0) - (server ? 1 : 0);
  return (events['oom_kill'] ?? 0) === 0 ? 'nothing' : `${server ? 'the server and ' : ''}${commands} commands`;
}

function counted(result: SwarmLoadResult, read: (account: NonNullable<ReturnType<typeof last>>['account']) => number): string {
  const account = last(result)?.account;
  return account === undefined ? '-' : `${read(account)} of ${account.members}`;
}

function shown(value: Shown): string {
  if (value === undefined) return '-';
  return typeof value === 'number' ? String(Math.round(value * 10) / 10) : value;
}

if (values.compare) {
  const [before, after] = positionals;
  if (before === undefined || after === undefined) throw new Error('--compare needs two result directories');
  process.stdout.write(`${table(await resultsIn(before), await resultsIn(after))}\n`);
} else {
  await measure(positionals.length === 0 ? Object.keys(LOADS) : positionals);
}
