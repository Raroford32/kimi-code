import { cp, mkdir, writeFile } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { dirname, join } from 'node:path';

import { kimiCliCommand } from '#/fixtures/cli';
import { mergeKimiConfig, writeKimiConfig } from '#/fixtures/config';
import { runGit } from '#/fixtures/git';
import { createTestHome, type TestHome } from '#/fixtures/home';
import type { NodeCommand } from '#/fixtures/process';
import { sleep } from '#/fixtures/wait';
import { KapProcess } from '#/kap/process';
import { HealthProbe, latencySummary, percentile, type HealthSample, type LatencySummary } from '#/load/health-probe';
import { INSPECTOR_DIR_ENV, INSPECTOR_PRELOAD, ProcessInspector, type CpuProfile, type MajorCollection } from '#/load/inspector';
import { cgroupCommand, memoryCgroup, type KernelKill, type MemoryCgroup } from '#/load/memory-cgroup';
import { LoadModel, type LoadModelSpec, type LoadModelStats } from '#/load/model';
import { listeningProcess, processesWithEnvironment, processName, ProcessSampler, type ProcessSample } from '#/load/process-sampler';
import { SlowLink } from '#/load/slow-link';
import { swarmAccount, type SwarmAccount } from '#/load/swarm-account';
import { SwarmClient } from '#/load/swarm-client';
import { LOAD_COMMAND, loadWorkspaceFiles, planPrompt, STANDARD_MEMBER, type SwarmMemberProfile, type SwarmPlan } from '#/load/swarm-script';
import { fakeModelConfig, type FakeProviderType } from '#/model/provider-config';

export type SwarmInterruption =
  | { readonly type: 'cancel' | 'cancel-goal'; readonly afterReports: number }
  | { readonly type: 'reconnect'; readonly afterReports: number; readonly awayMs: number }
  | { readonly type: 'rate-limit'; readonly afterLaunches: number; readonly forMs: number }
  | { readonly type: 'outage'; readonly afterReports: number; readonly forMs: number };

export interface SwarmLoad extends Omit<LoadModelSpec, 'member'> {
  readonly members: number;
  readonly provider?: FakeProviderType;
  readonly rounds?: readonly number[];
  readonly resumes?: number;
  readonly memoryMiB?: number;
  readonly member?: Partial<SwarmMemberProfile>;
  readonly interruption?: SwarmInterruption;
  readonly maxStreams?: number;
  readonly refusalStatus?: number;
  readonly limitMs?: number;
}

export interface SwarmLoadOptions {
  readonly name: string;
  readonly load: SwarmLoad;
  readonly command?: NodeCommand;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly watchedMembers?: number;
  readonly slowBytesPerSecond?: number;
  readonly cpuProfile?: boolean;
  readonly cpuProfileSlices?: { readonly everyMs: number; readonly save: (slice: CpuProfileSlice) => Promise<void> };
  readonly heapSnapshots?: { readonly dir: string; readonly atLaunches: number };
  readonly keepDataIn?: string;
  readonly onProgress?: (line: string) => void;
  readonly signal?: AbortSignal;
}

export interface CpuProfileSlice {
  readonly index: number;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly profile: CpuProfile;
}

export type SwarmEnding = 'finished' | 'interrupted' | 'time-limit' | 'stopped' | 'server-exited';

export interface HeapSample {
  readonly at: number;
  readonly usedMiB: number;
  readonly externalMiB: number;
}

export interface ContextSample {
  readonly at: number;
  readonly active: number;
  readonly contextMiB: number;
}

export interface FullCollection extends ContextSample {
  readonly liveMiB: number;
  readonly ms: number;
}

export interface SwarmRound {
  readonly round: number;
  readonly pass: number;
  readonly ending: SwarmEnding;
  readonly totalMs: number;
  readonly firstLaunchMs?: number;
  readonly lastLaunchMs?: number;
  readonly completionsPerMinute: number;
  readonly peakActive: number;
  readonly health: LatencySummary;
  readonly cpuPct: { readonly process: number; readonly mainThread: number };
  readonly mainThreadSeconds: number;
  readonly rssEndMiB: number;
  readonly heapEndMiB: number;
  readonly heapAfterCollectionMiB?: number;
  readonly account: SwarmAccount;
}

export interface InterruptionReport {
  readonly type: SwarmInterruption['type'];
  readonly atMs: number;
  readonly requestMs?: number;
  readonly quietAfterMs?: number;
  readonly streamsAfter10s?: number;
  readonly commandsAfter10s?: number;
  readonly requestsAfterwards?: number;
}

export interface SwarmLoadResult {
  readonly schema: 1;
  readonly name: string;
  readonly load: SwarmLoad;
  readonly entry: string;
  readonly machine: { readonly cpus: number; readonly memoryMiB: number; readonly node: string };
  readonly ending: SwarmEnding;
  readonly failure?: string;
  readonly totalMs: number;
  readonly health: { readonly idle: LatencySummary; readonly load: LatencySummary };
  readonly memory: {
    readonly rssStartMiB: number;
    readonly rssPeakMiB: number;
    readonly rssEndMiB: number;
    readonly heapStartMiB: number;
    readonly heapPeakMiB: number;
    readonly heapAfterCollectionMiB?: number;
    readonly externalPeakMiB: number;
    readonly heapLimitMiB: number;
    readonly childrenPeakMiB: number;
    readonly liveHeapPeakMiB: number;
    readonly atFullContext?: FullCollection;
    readonly cgroup?: { readonly limitMiB: number; readonly peakMiB: number; readonly events: Readonly<Record<string, number>>; readonly kills: readonly KernelKill[] };
  };
  readonly cpu: { readonly processPct: number; readonly mainThreadPct: number; readonly mainThreadPeakPct: number; readonly machinePct: number; readonly processSeconds: number };
  readonly openFiles: { readonly start: number; readonly peak: number; readonly end: number };
  readonly processes: { readonly peak: number; readonly end: number; readonly leftAfterShutdown: readonly string[] };
  readonly shutdown: { readonly ms: number; readonly problem?: string };
  readonly interruption?: InterruptionReport;
  readonly rounds: readonly SwarmRound[];
  readonly clients: Readonly<Record<'page' | 'slow', ClientReport>>;
  readonly serverName: string;
  readonly model: Omit<LoadModelStats, 'members' | 'mainResults' | 'memberRequests' | 'at'>;
}

export interface ClientReport {
  readonly frames: Readonly<Record<string, number>>;
  readonly receivedMiB: number;
  readonly largestFrameMiB: number;
  readonly lagMs: { readonly p50: number; readonly p99: number; readonly max: number };
  readonly disconnections: readonly { readonly atMs: number; readonly code: number; readonly reason: string }[];
}

export interface SwarmLoadRun {
  readonly result: SwarmLoadResult;
  readonly series: {
    readonly health: readonly HealthSample[];
    readonly process: readonly ProcessSample[];
    readonly heap: readonly HeapSample[];
    readonly collections: readonly MajorCollection[];
    readonly contexts: readonly ContextSample[];
    readonly requests: LoadModelStats['memberRequests'];
  };
  readonly results: readonly string[];
  readonly cpuProfile?: CpuProfile;
}

const SAMPLE_MS = 500;
const POLL_MS = 500;
const IDLE_MS = 3_000;
const QUIET_LIMIT_MS = 60_000;
const DEFAULT_LIMIT_MS = 45 * 60_000;
const MIB = 1024 * 1024;

export async function runSwarmLoad(options: SwarmLoadOptions): Promise<SwarmLoadRun> {
  const home = await createTestHome('swarm-load');
  const profile: SwarmMemberProfile = { ...STANDARD_MEMBER, ...options.load.member };
  const command = options.command ?? kimiCliCommand();
  const { worksOnAtOnce, headersSent, strictWindow, maxStreams, refusalStatus, provider } = options.load;
  const model = await LoadModel.start({ member: profile, worksOnAtOnce, headersSent, strictWindow });
  const cgroup = options.load.memoryMiB === undefined ? undefined : memoryCgroup(`testkit-swarm-${process.pid}`, options.load.memoryMiB);
  try {
    if (maxStreams !== undefined) await model.rateLimit({ maxStreams, status: refusalStatus });
    await writeWorkspace(home);
    await writeKimiConfig(home.dataDir, mergeKimiConfig(fakeModelConfig(model, { type: provider, maxContextSize: strictWindow }), { defaultPermissionMode: 'yolo' }));
    const inspected: NodeCommand = { ...command, imports: [...(command.imports ?? []), INSPECTOR_PRELOAD.href] };
    const server = await KapProcess.start({
      home,
      command: cgroup === undefined ? inspected : cgroupCommand(cgroup, inspected),
      env: { KIMI_CODE_PERSISTENCE_MINIDB_READMODEL: undefined, [INSPECTOR_DIR_ENV]: home.root, ...options.env },
    });
    return await new LoadRun(options, profile, command, home, model, server, cgroup).run();
  } finally {
    killProcesses(processesWithEnvironment(`KIMI_CODE_HOME=${home.dataDir}`));
    await model.close();
    if (options.keepDataIn !== undefined) await cp(home.dataDir, options.keepDataIn, { recursive: true });
    await home.remove();
    cgroup?.remove();
  }
}

function killProcesses(processes: readonly { readonly pid: number }[]): void {
  for (const { pid } of processes) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      continue;
    }
  }
}

class LoadRun {
  private readonly options: SwarmLoadOptions;
  private readonly profile: SwarmMemberProfile;
  private readonly command: NodeCommand;
  private readonly home: TestHome;
  private readonly model: LoadModel;
  private readonly server: KapProcess;
  private readonly cgroup: MemoryCgroup | undefined;
  private readonly sampler: ProcessSampler;
  private readonly serverName: string;
  private readonly health: HealthSample[] = [];
  private readonly heap: HeapSample[] = [];
  private readonly rounds: SwarmRound[] = [];
  private readonly contexts: ContextSample[] = [];
  private fullCollection: FullCollection | undefined;
  private inspector: ProcessInspector | undefined;
  private interruption: InterruptionReport | undefined;
  private snapshotTaken = false;

  constructor(options: SwarmLoadOptions, profile: SwarmMemberProfile, command: NodeCommand, home: TestHome, model: LoadModel, server: KapProcess, cgroup: MemoryCgroup | undefined) {
    this.options = options;
    this.profile = profile;
    this.command = command;
    this.home = home;
    this.model = model;
    this.server = server;
    this.cgroup = cgroup;
    this.sampler = new ProcessSampler(listeningProcess(Number(new URL(server.origin).port)) ?? server.pid);
    this.serverName = processName(this.sampler.pid);
  }

  async run(): Promise<SwarmLoadRun> {
    const { load } = this.options;
    const inspector = await ProcessInspector.attach(this.home.root, this.sampler.pid);
    this.inspector = inspector;
    const heapLimitMiB = await inspector.heapLimitMiB();
    const session = await this.server.createSession({ agentConfig: { swarm_mode: true } });
    if (load.interruption?.type === 'cancel-goal') await this.setGoal(session.id, { goal_objective: 'Finish the swarm.' });
    const page = new SwarmClient({ url: this.server.wsUrl, token: this.server.token, sessionId: session.id, reconnectMs: 1_000 });
    const link = await SlowLink.open(this.server.wsUrl, this.options.slowBytesPerSecond ?? 32 * 1024);
    const slow = new SwarmClient({ url: link.url, token: this.server.token, sessionId: session.id, reconnectMs: 1_000 });
    await page.connect();
    await slow.connect();
    this.watchMembers(page, slow);
    const probe = new HealthProbe(this.server.origin);
    this.sampler.start(SAMPLE_MS);
    const heapTimer = setInterval(() => void this.sampleHeap(), 1_000);
    await this.sampleHeap();
    await sleep(IDLE_MS);
    const idle = latencySummary(await probe.take());
    const startedAt = epochNow();
    if (this.options.cpuProfile === true) await inspector.startCpuProfile();
    const stopSlicing = this.sliceCpuProfile(inspector);
    let ending: SwarmEnding = 'finished';
    let failure: string | undefined;
    try {
      for (const round of planned(load)) {
        const plan = round.pass === 1 ? round : { ...round, resume: launchedAgents(page, round.members) };
        ending = await this.round(plan, page, probe, session.id, startedAt);
        if (ending !== 'finished') break;
      }
    } catch (error) {
      failure = describeError(error);
    }
    const endedAt = this.sampler.exitedAt ?? epochNow();
    await stopSlicing();
    if (this.sampler.exitedAt !== undefined) {
      ending = 'server-exited';
      failure = this.server.describe();
    }
    const cpuProfile = this.options.cpuProfile === true && ending !== 'server-exited' ? await inspector.stopCpuProfile() : undefined;
    this.health.push(...(await probe.take()));
    await probe.stop();
    clearInterval(heapTimer);
    if (ending !== 'server-exited') await sleep(2_000);
    this.sampler.sample();
    const heapAfterCollectionMiB = ending === 'server-exited' ? undefined : await collected(inspector);
    if (this.options.heapSnapshots !== undefined && ending !== 'server-exited') await inspector.heapSnapshot(join(this.options.heapSnapshots.dir, `${this.options.name}-end.heapsnapshot`));
    const stats = await this.model.stats();
    const collections = await ProcessInspector.majorCollections(this.home.root, this.sampler.pid);
    this.sampler.stop();
    const clients = { page: clientReport(page, startedAt), slow: clientReport(slow, startedAt) };
    await page.disconnect();
    await slow.disconnect();
    await link.close();
    inspector.close();
    const shutdown = await this.shutdown();
    const { members: _members, mainResults, memberRequests, at: _at, ...modelStats } = stats;
    const samples = this.sampler.samples;
    const during = samples.filter((sample) => sample.at >= startedAt && sample.at <= endedAt);
    return {
      result: {
        schema: 1,
        name: this.options.name,
        load,
        entry: this.command.entry,
        machine: { cpus: cpus().length, memoryMiB: Math.round(totalmem() / MIB), node: process.version },
        ending,
        failure,
        totalMs: endedAt - startedAt,
        health: { idle, load: latencySummary(this.health.filter((sample) => sample.at >= startedAt && sample.at <= endedAt)) },
        memory: {
          rssStartMiB: samples[0]?.rssMiB ?? 0,
          rssPeakMiB: peak(samples, (sample) => sample.rssMiB),
          rssEndMiB: samples.at(-1)?.rssMiB ?? 0,
          heapStartMiB: this.heap[0]?.usedMiB ?? 0,
          heapPeakMiB: peak(this.heap, (sample) => sample.usedMiB),
          heapAfterCollectionMiB,
          externalPeakMiB: peak(this.heap, (sample) => sample.externalMiB),
          heapLimitMiB,
          childrenPeakMiB: peak(samples, (sample) => sample.childrenRssMiB),
          liveHeapPeakMiB: peak(collections, (collection) => collection.afterMiB),
          atFullContext: this.fullCollection,
          cgroup: this.cgroup === undefined ? undefined : { limitMiB: load.memoryMiB!, peakMiB: this.cgroup.peakMiB(), events: this.cgroup.events(), kills: this.cgroup.kills() },
        },
        cpu: { ...cpuBetween(during), mainThreadPeakPct: peakMainThread(during), machinePct: mean(during, (sample) => sample.machineCpuPct), processSeconds: ((during.at(-1)?.cpuMs ?? 0) - (during[0]?.cpuMs ?? 0)) / 1_000 },
        openFiles: { start: samples[0]?.openFiles ?? 0, peak: peak(samples, (sample) => sample.openFiles), end: samples.at(-1)?.openFiles ?? 0 },
        processes: { peak: peak(samples, (sample) => sample.children), end: samples.at(-1)?.children ?? 0, leftAfterShutdown: shutdown.left },
        shutdown: { ms: shutdown.ms, problem: shutdown.problem },
        interruption: this.interruption,
        rounds: this.rounds,
        clients,
        serverName: this.serverName,
        model: modelStats,
      },
      series: { health: this.health, process: samples, heap: this.heap, collections, contexts: this.contexts, requests: memberRequests },
      results: mainResults,
      cpuProfile,
    };
  }

  private async round(plan: SwarmPlan, page: SwarmClient, probe: HealthProbe, sessionId: string, runStartedAt: number): Promise<SwarmEnding> {
    const limitMs = this.options.load.limitMs ?? DEFAULT_LIMIT_MS;
    const startedAt = epochNow();
    const endedBefore = page.endedTurns;
    const resultsBefore = (await this.model.stats()).mainResults.length;
    await this.server.prompt(sessionId, planPrompt(plan));
    let peakActive = 0;
    let nextLine = 0;
    let ending: SwarmEnding | undefined;
    while (ending === undefined) {
      const stats = await this.model.stats();
      const members = stats.members.filter((member) => member.pass === plan.pass && member.item.startsWith(`r${plan.round}-`));
      const reported = members.filter((member) => member.reports > 0).length;
      peakActive = Math.max(peakActive, members.length - reported);
      const context: ContextSample = { at: epochNow(), active: members.length - reported, contextMiB: members.reduce((total, member) => total + (member.reports > 0 ? 0 : member.contextBytes), 0) / MIB };
      this.contexts.push(context);
      if (reported > 0 && this.fullCollection === undefined) this.fullCollection = await this.collectAt(context);
      await this.maybeSnapshot(members.length);
      if (this.sampler.exitedAt !== undefined) ending = 'server-exited';
      else if (page.endedTurns > endedBefore) ending = 'finished';
      else if (this.options.signal?.aborted === true) ending = 'stopped';
      else if (epochNow() - runStartedAt > limitMs) ending = 'time-limit';
      else if (await this.interrupted(stats, members.length, reported, plan, page, sessionId, startedAt)) ending = 'interrupted';
      if (epochNow() >= nextLine) {
        nextLine = epochNow() + 10_000;
        const sample = this.sampler.samples.at(-1);
        this.options.onProgress?.(`${this.options.name} r${plan.round}p${plan.pass} +${Math.round((epochNow() - startedAt) / 1_000)}s launched ${members.length}/${plan.members} reported ${reported} streams ${stats.activeStreams} rss ${Math.round(sample?.rssMiB ?? 0)} heap ${Math.round(this.heap.at(-1)?.usedMiB ?? 0)} children ${sample?.children ?? 0}`);
      }
      if (ending === undefined) await sleep(POLL_MS);
    }
    const endedAt = epochNow();
    const health = await probe.take();
    this.health.push(...health);
    const stats = await this.model.stats();
    const members = stats.members.filter((member) => member.pass === plan.pass && member.item.startsWith(`r${plan.round}-`));
    const launches = members.map((member) => member.firstRequestAt - startedAt);
    const during = this.sampler.samples.filter((sample) => sample.at >= startedAt && sample.at <= endedAt);
    const call = page.swarmCalls.at(-1);
    const cpu = cpuBetween(during);
    this.rounds.push({
      round: plan.round,
      pass: plan.pass,
      ending,
      totalMs: endedAt - startedAt,
      firstLaunchMs: launches.length === 0 ? undefined : Math.min(...launches),
      lastLaunchMs: launches.length === 0 ? undefined : Math.max(...launches),
      completionsPerMinute: (members.filter((member) => member.reports > 0).length * 60_000) / (endedAt - startedAt),
      peakActive,
      health: latencySummary(health.filter((sample) => sample.at >= startedAt && sample.at <= endedAt)),
      cpuPct: { process: cpu.processPct, mainThread: cpu.mainThreadPct },
      mainThreadSeconds: ((during.at(-1)?.mainCpuMs ?? 0) - (during[0]?.mainCpuMs ?? 0)) / 1_000,
      rssEndMiB: during.at(-1)?.rssMiB ?? 0,
      heapEndMiB: this.heap.at(-1)?.usedMiB ?? 0,
      heapAfterCollectionMiB: ending === 'finished' ? await collected(this.inspector!) : undefined,
      account: swarmAccount({
        plan,
        reportChars: this.profile.reportChars,
        members: stats.members,
        result: stats.mainResults[resultsBefore],
        call,
        tasks: page.tasks.filter((task) => task.parent_tool_call_id === call?.itemId),
        rows: [...page.rows.values()].filter((row) => row.parent_tool_call_id === call?.itemId),
      }),
    });
    return ending;
  }

  private async interrupted(stats: LoadModelStats, launched: number, reported: number, plan: SwarmPlan, page: SwarmClient, sessionId: string, startedAt: number): Promise<boolean> {
    const { interruption } = this.options.load;
    if (interruption === undefined || this.interruption !== undefined) return false;
    const atMs = epochNow() - startedAt;
    switch (interruption.type) {
      case 'rate-limit':
        if (launched < interruption.afterLaunches * plan.members) return false;
        await this.model.rateLimit({ forMs: interruption.forMs });
        this.interruption = { type: interruption.type, atMs };
        return false;
      case 'outage':
        if (reported < interruption.afterReports * plan.members) return false;
        await this.model.outage(interruption.forMs);
        this.interruption = { type: interruption.type, atMs };
        return false;
      case 'reconnect':
        if (reported < interruption.afterReports * plan.members) return false;
        this.interruption = { type: interruption.type, atMs };
        await page.disconnect();
        setTimeout(() => void page.connect().catch(() => undefined), interruption.awayMs);
        return false;
      case 'cancel':
      case 'cancel-goal': {
        if (reported < interruption.afterReports * plan.members) return false;
        const askedAt = epochNow();
        if (interruption.type === 'cancel') await this.server.cancel(sessionId);
        else await this.setGoal(sessionId, { goal_control: 'cancel' });
        this.interruption = { type: interruption.type, atMs, requestMs: epochNow() - askedAt, ...(await this.quiet(askedAt, stats)) };
        return true;
      }
      default: {
        const unknown: never = interruption;
        throw new Error(`Unknown interruption ${JSON.stringify(unknown)}`);
      }
    }
  }

  private setGoal(sessionId: string, agentConfig: Readonly<Record<string, string>>): Promise<unknown> {
    return this.server.rest.post(`/api/v1/sessions/${sessionId}/profile`, { agent_config: agentConfig });
  }

  private async quiet(askedAt: number, before: LoadModelStats): Promise<Pick<InterruptionReport, 'quietAfterMs' | 'streamsAfter10s' | 'commandsAfter10s' | 'requestsAfterwards'>> {
    let streamsAfter10s: number | undefined;
    let commandsAfter10s: number | undefined;
    for (;;) {
      const stats = await this.model.stats();
      const commands = this.sampler.running(LOAD_COMMAND);
      const elapsed = epochNow() - askedAt;
      const silent = stats.activeStreams === 0 && commands === 0;
      if (streamsAfter10s === undefined && elapsed >= 10_000) {
        streamsAfter10s = stats.activeStreams;
        commandsAfter10s = commands;
      }
      if ((silent && streamsAfter10s !== undefined) || elapsed > QUIET_LIMIT_MS) {
        const last = Math.max(...stats.members.map((member) => member.lastEventAt));
        return { quietAfterMs: silent ? Math.max(0, last - askedAt) : undefined, streamsAfter10s, commandsAfter10s, requestsAfterwards: stats.requests - before.requests };
      }
      await sleep(POLL_MS);
    }
  }

  private async shutdown(): Promise<{ readonly ms: number; readonly problem?: string; readonly left: readonly string[] }> {
    const askedAt = epochNow();
    let problem: string | undefined;
    let left: readonly string[] = [];
    if (this.sampler.exitedAt !== undefined) {
      left = [...this.sampler.survivors(), ...processesWithEnvironment(`KIMI_CODE_HOME=${this.home.dataDir}`)].map(({ pid, command }) => `${pid} ${command.slice(0, 160)}`);
    }
    try {
      await this.server.close();
    } catch (error) {
      problem = describeError(error).slice(0, 4_000);
    }
    const ms = epochNow() - askedAt;
    const after = [...this.sampler.survivors(), ...processesWithEnvironment(`KIMI_CODE_HOME=${this.home.dataDir}`)];
    killProcesses(after);
    if (left.length === 0) left = after.map(({ pid, command }) => `${pid} ${command.slice(0, 160)}`);
    return { ms, problem, left: [...new Set(left)] };
  }

  private async collectAt(context: ContextSample): Promise<FullCollection | undefined> {
    const startedAt = epochNow();
    const liveMiB = await collected(this.inspector!).catch(() => undefined);
    return liveMiB === undefined ? undefined : { ...context, liveMiB, ms: epochNow() - startedAt };
  }

  private sliceCpuProfile(inspector: ProcessInspector): () => Promise<void> {
    const slices = this.options.cpuProfileSlices;
    if (slices === undefined) return () => Promise.resolve();
    let stopped = false;
    const run = async (): Promise<void> => {
      for (let index = 0; !stopped; index += 1) {
        const startedAt = epochNow();
        await inspector.startCpuProfile();
        while (!stopped && epochNow() - startedAt < slices.everyMs) await sleep(100);
        const profile = await inspector.stopCpuProfile();
        await slices.save({ index, startedAt, endedAt: epochNow(), profile });
      }
    };
    const slicing = run().catch(() => undefined);
    return () => {
      stopped = true;
      return slicing;
    };
  }

  private watchMembers(...clients: readonly SwarmClient[]): void {
    const wanted = this.options.watchedMembers ?? 4;
    for (const client of clients) {
      client.onChange(() => {
        if (client.subscribed.size > wanted) return;
        const members = client.tasks.flatMap((task) => (task.status === 'running' && task.child_agent_id !== undefined ? [task.child_agent_id] : [])).slice(0, wanted);
        if (members.some((id) => !client.subscribed.has(id))) client.watch(members);
      });
    }
  }

  private async sampleHeap(): Promise<void> {
    const usage = await this.inspector?.heap().catch(() => undefined);
    if (usage !== undefined) this.heap.push({ at: epochNow(), usedMiB: usage.usedMiB, externalMiB: usage.externalMiB });
  }

  private async maybeSnapshot(launched: number): Promise<void> {
    const wanted = this.options.heapSnapshots;
    if (wanted === undefined || this.snapshotTaken || launched < wanted.atLaunches) return;
    this.snapshotTaken = true;
    await this.inspector!.heapSnapshot(join(wanted.dir, `${this.options.name}-running.heapsnapshot`));
  }
}

function planned(load: SwarmLoad): readonly SwarmPlan[] {
  const fresh = (load.rounds ?? [load.members]).map((members, index) => ({ round: index + 1, pass: 1, members }));
  const again = Array.from({ length: load.resumes ?? 0 }, (_, index) => ({ round: 1, pass: index + 2, members: load.members }));
  return [...fresh, ...again];
}

function launchedAgents(page: SwarmClient, members: number): readonly string[] {
  const first = page.swarmCalls[0]?.itemId;
  const agents = new Map(page.tasks.flatMap((task) => (task.parent_tool_call_id === first && task.child_agent_id !== undefined && task.swarm_index !== undefined ? [[task.swarm_index, task.child_agent_id] as const] : [])));
  return Array.from({ length: members }, (_, index) => {
    const agentId = agents.get(index + 1);
    if (agentId === undefined) throw new Error(`Member ${index + 1} of the first round never appeared in a task frame, so it cannot be resumed`);
    return agentId;
  });
}

async function writeWorkspace(home: TestHome): Promise<void> {
  for (const [path, text] of loadWorkspaceFiles()) {
    const target = join(home.workspace, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text);
  }
  await mkdir(join(home.workspace, 'notes'));
  await runGit(home.workspace, ['init', '-q', '-b', 'main']);
  await runGit(home.workspace, ['add', '-A']);
  await runGit(home.workspace, ['commit', '-q', '-m', 'initial']);
}

async function collected(inspector: ProcessInspector): Promise<number> {
  await inspector.collectGarbage();
  return (await inspector.heap()).usedMiB;
}

function clientReport(client: SwarmClient, startedAt: number): ClientReport {
  return {
    frames: Object.fromEntries(client.frameCounts),
    receivedMiB: client.bytes / MIB,
    largestFrameMiB: client.largestFrame / MIB,
    lagMs: { p50: percentile(client.lagMs, 0.5), p99: percentile(client.lagMs, 0.99), max: percentile(client.lagMs, 1) },
    disconnections: client.disconnections.map(({ at, code, reason }) => ({ atMs: at - startedAt, code, reason })),
  };
}

function cpuBetween(samples: readonly ProcessSample[]): { readonly processPct: number; readonly mainThreadPct: number } {
  const first = samples[0];
  const last = samples.at(-1);
  if (first === undefined || last === undefined || last.at === first.at) return { processPct: 0, mainThreadPct: 0 };
  const elapsed = last.at - first.at;
  return { processPct: (100 * (last.cpuMs - first.cpuMs)) / elapsed, mainThreadPct: (100 * (last.mainCpuMs - first.mainCpuMs)) / elapsed };
}

function peakMainThread(samples: readonly ProcessSample[]): number {
  const window = 10;
  return samples.reduce((highest, sample, index) => (index < window ? highest : Math.max(highest, cpuBetween([samples[index - window]!, sample]).mainThreadPct)), cpuBetween(samples).mainThreadPct);
}

function peak<Sample>(samples: readonly Sample[], of: (sample: Sample) => number): number {
  return samples.reduce((highest, sample) => Math.max(highest, of(sample)), 0);
}

function mean<Sample>(samples: readonly Sample[], of: (sample: Sample) => number): number {
  return samples.length === 0 ? 0 : samples.reduce((total, sample) => total + of(sample), 0) / samples.length;
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message}\ncause: ${error.cause.message}` : error.message;
}

function epochNow(): number {
  return performance.timeOrigin + performance.now();
}
