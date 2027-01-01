#!/usr/bin/env node
import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { availableParallelism, freemem, homedir, setPriority, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';

const USAGE = `Shows where the time of swarms went, from the sessions and logs on this machine.

  node swarm-times.mjs [--home <directory>] [--last <swarms>] [--details <swarms>] [--min <subagents>]

  --home     the data directory of Kimi Code (default: KIMI_CODE_HOME or ~/.kimi-code)
  --last     how many swarms to list (default: 40)
  --details  for how many swarms to list the slowest subagents (default: 4)
  --min      how many subagents a swarm needs to count in the comparison (default: 20)

It needs Node.js 22 or newer and nothing else. It only reads. The output is safe to share: it has dates, short ids,
counts and seconds, but no prompts, commands, paths, file names or replies.`;

const LEGEND = `n: subagents. total: from the call to its result. started: until the last one had started. Then how many were at work at once, average/most.
Seconds per subagent, on average: start: waited to be started. model: waited for the model. refus: was refused by the provider, paused after that, or waited in line for it.
cmd: ran commands. turn: its commands waited for their turn. tool: ran other tools. done: had finished and waited for the others.
req: requests. tok: output tokens. s/req and s/cmd: one request and one command, median/90th percentile.
next: what the parent agent did until its next swarm. mdl: the same letter means the same model and thinking effort.`;

const VERSIONS = {
  old: 'before the updates',
  new1: 'after the first update',
  new2: 'after the second update',
  new3: 'after the third update',
  new4: 'after the fourth update',
  new: 'after one of the updates, the log does not tell which',
};
const LIMIT_BEFORE_THE_UPDATES = 128;
const SECOND_UPDATE_MERGED_AT = Date.parse('2026-12-30T15:45:15Z');
const THIRD_UPDATE_NOT_BEFORE = Date.parse('2026-12-31T20:00:00Z');

const LOOP_RECORD = 'context.append_loop_event';
const RECORDS = new Set([
  LOOP_RECORD, 'turn.prompt', 'turn.ended', 'usage.record', 'tools.settled', 'llm.tools_snapshot', 'subagent.spawned', 'subagent.completed', 'subagent.failed', 'subagent.cancelled',
  'full_compaction.begin', 'full_compaction.complete', 'full_compaction.cancel', 'interaction.request', 'interaction.resolved', 'auto_review.decision',
]);
const LOOP_EVENTS = new Set(['step.begin', 'step.end', 'tool.call', 'tool.result']);
const LOG_LINES = / (?:engine\.memory |commands of agents get |commands wait for running ones|model requests wait |swarm: the server |the server did not respond|the system killed a command)/;

const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'Grep', 'Glob']);
const COMMAND_CLASSES = [
  ['installs', /\b(?:npm|pnpm|yarn|bun|pip3?|uv|poetry|apt|apt-get|cargo|go|gem|brew)\s+(?:-\S+\s+)*(?:ci|i|install|add|sync|fetch|get|update|download)\b/],
  ['builds and tests', /\b(?:cargo|go\s+(?:build|test|vet)|make|cmake|ninja|gradlew?|mvn|bazel|tsc|tsgo|vite|webpack|vitest|jest|mocha|pytest|tox|ctest|dotnet|rustc|gcc|g\+\+|clang\S*|eslint|oxlint|biome|ruff|mypy|pyright|playwright|cypress|forge|hardhat)\b|\b(?:npm|pnpm|yarn|bun)\s.*\b(?:build|test|lint|check|typecheck|dev|start)/],
  ['scripts', /\b(?:python[\d.]*|node|deno|bun|ruby|perl|php|tsx|ts-node|npx|java|bash|sh|docker)\s/],
  ['small commands', /(?:)/],
];

const ACTIVITIES_BY_RANK = ['command', 'tool', 'approval', 'turn', 'model', 'refused'];
const NOTABLE_REFUSAL_MS = 1_000;
const NOTABLE_WAIT_MS = 200;
const LONG_ANSWER_MS = 1_000;
const CUT_OFF_AFTER_MS = 120_000;
const SPAWN_SLACK_MS = 1_000;
const SESSIONS_AT_ONCE = 16;

async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      home: { type: 'string' },
      last: { type: 'string', default: '40' },
      details: { type: 'string', default: '4' },
      min: { type: 'string', default: '20' },
    },
  });
  if (values.help === true) {
    say(USAGE);
    return;
  }
  giveWayToOtherPrograms();
  const home = resolve(values.home ?? process.env.KIMI_CODE_HOME ?? join(homedir(), '.kimi-code'));
  const sessions = await sessionsWithSubagents(join(home, 'sessions'));
  const log = await readServerLog(join(home, 'logs'));
  const readers = new ReaderPool();
  const swarms = [];
  await forEachAtOnce(sessions, SESSIONS_AT_ONCE, async (session) => {
    swarms.push(...await swarmsOf(session, readers));
  });
  readers.close();
  swarms.sort((a, b) => a.from - b.from);
  for (const swarm of swarms) swarm.version = versionOf(swarm, log);
  print({ swarms, sessions: sessions.length, unreadable: readers.unreadable, log, last: Number(values.last), details: Number(values.details), min: Number(values.min) });
}

function giveWayToOtherPrograms() {
  try {
    setPriority(19);
  } catch {
    return;
  }
}

async function sessionsWithSubagents(root) {
  const sessions = [];
  for (const workspace of await directoriesIn(root)) {
    for (const id of await directoriesIn(join(root, workspace))) {
      const agents = join(root, workspace, id, 'agents');
      if ((await directoriesIn(agents)).length > 1) sessions.push({ id: id.replace(/^session_/, '').slice(0, 8), agents });
    }
  }
  return sessions;
}

async function directoriesIn(path) {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map(({ name }) => name);
}

async function forEachAtOnce(items, atOnce, run) {
  const queue = [...items];
  const work = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await run(item);
  };
  await Promise.all(Array.from({ length: atOnce }, work));
}

class ReaderPool {
  unreadable = 0;
  idle = [];
  waiting = [];
  size = 0;

  read(path) {
    return new Promise((settle) => {
      this.waiting.push({ path, settle });
      this.startNext();
    });
  }

  startNext() {
    if (this.waiting.length === 0) return;
    if (this.idle.length === 0 && this.size < availableParallelism()) {
      this.idle.push(new Worker(fileURLToPath(import.meta.url)));
      this.size += 1;
    }
    const worker = this.idle.pop();
    if (worker === undefined) return;
    const { path, settle } = this.waiting.shift();
    worker.once('message', (timeline) => {
      if (timeline === undefined) this.unreadable += 1;
      this.idle.push(worker);
      settle(timeline);
      this.startNext();
    });
    worker.postMessage(path);
  }

  close() {
    for (const worker of this.idle) void worker.terminate();
  }
}

async function* linesOf(path) {
  let rest = [];
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
    let from = 0;
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, from)) {
      const line = chunk.subarray(from, end);
      yield rest.length === 0 ? line : Buffer.concat([...rest, line]);
      rest = [];
      from = end + 1;
    }
    if (from < chunk.length) rest.push(chunk.subarray(from));
  }
  if (rest.length > 0) yield Buffer.concat(rest);
}

function neededRecordIn(line) {
  const start = line.toString('latin1', 0, 300);
  const type = /^\{"type":"([^"]+)"/.exec(start)?.[1];
  if (type !== undefined && !RECORDS.has(type)) return undefined;
  const event = type === LOOP_RECORD ? /"event":\{"type":"([^"]+)"/.exec(start)?.[1] : undefined;
  if (event !== undefined && !LOOP_EVENTS.has(event)) return undefined;
  try {
    return JSON.parse(line.toString('utf8'));
  } catch {
    return undefined;
  }
}

function writtenAt(line) {
  return Number(/"time":(\d{13})\}\s*$/.exec(line.toString('latin1', Math.max(0, line.length - 40)))?.[1]);
}

function emptyTimeline() {
  return { requests: [], tools: [], turns: [], approvals: [], compactions: [], swarms: [], spawns: [], ends: [], limits: [], lastAt: 0 };
}

async function timelineOf(path) {
  const timeline = emptyTimeline();
  const calls = new Map();
  const asked = new Map();
  let request;
  let turn;
  let compaction;

  const answered = (at) => {
    if (request !== undefined) request.to ??= at;
  };

  const addLoopEvent = (event, at) => {
    switch (event.type) {
      case 'step.begin':
        request = { from: at, to: undefined, ok: false };
        break;
      case 'step.end':
        if (request === undefined) break;
        answered(at);
        timeline.requests.push({ ...request, ...answerIn(event) });
        request = undefined;
        break;
      case 'tool.call': {
        answered(at);
        const tool = { kind: event.name === 'Bash' ? 'command' : 'tool', of: classOf(event), from: at, to: undefined, ms: 0 };
        const swarm = event.name === 'AgentSwarm' ? { call: event.toolCallId, from: at, to: undefined, size: membersIn(event.args) } : undefined;
        if (swarm === undefined) timeline.tools.push(tool);
        else timeline.swarms.push(swarm);
        calls.set(event.uuid ?? event.toolCallId, { tool, swarm });
        break;
      }
      case 'tool.result': {
        const call = calls.get(event.parentUuid) ?? calls.get(event.toolCallId);
        if (call === undefined) break;
        call.tool.to = at;
        call.tool.ms = event.result?.durationMs ?? at - call.tool.from;
        if (call.swarm !== undefined) call.swarm.to = at;
        break;
      }
      default:
        break;
    }
  };

  for await (const line of linesOf(path)) {
    timeline.lastAt = writtenAt(line) || timeline.lastAt;
    const record = neededRecordIn(line);
    if (record === undefined) continue;
    const at = record.time;
    switch (record.type) {
      case LOOP_RECORD:
        addLoopEvent(record.event, at);
        break;
      case 'turn.prompt':
        turn = { from: at, to: undefined, refused: false };
        timeline.turns.push(turn);
        break;
      case 'turn.ended':
        if (turn === undefined) break;
        turn.to = at;
        turn.refused = record.error?.code === 'provider.rate_limit';
        turn = undefined;
        break;
      case 'usage.record':
        if (record.usageScope === 'turn' || record.usageScope === undefined) answered(at);
        break;
      case 'tools.settled':
      case 'llm.tools_snapshot': {
        const items = record.tools?.find?.(({ name }) => name === 'AgentSwarm')?.parameters?.properties?.items;
        if (items !== undefined) timeline.limits.push({ at, most: items.maxItems ?? Number.POSITIVE_INFINITY });
        break;
      }
      case 'subagent.spawned':
        timeline.spawns.push({ agent: record.subagentId, call: record.parentToolCallId, index: record.swarmIndex, model: `${record.model} ${record.thinkingEffort}`, at });
        break;
      case 'subagent.completed':
      case 'subagent.failed':
      case 'subagent.cancelled':
        timeline.ends.push({ agent: record.subagentId, completed: record.type === 'subagent.completed', at });
        break;
      case 'full_compaction.begin':
        compaction = { from: at, to: undefined };
        timeline.compactions.push(compaction);
        break;
      case 'full_compaction.complete':
      case 'full_compaction.cancel':
        if (compaction !== undefined) compaction.to = at;
        break;
      case 'interaction.request':
        if (record.kind === 'approval') asked.set(record.id, at);
        break;
      case 'interaction.resolved':
        if (asked.has(record.id)) timeline.approvals.push({ from: asked.get(record.id), to: at });
        break;
      case 'auto_review.decision':
        timeline.approvals.push({ from: at - record.durationMs, to: at });
        break;
      default:
        break;
    }
  }
  if (request !== undefined) timeline.requests.push(request);
  return timeline;
}

function answerIn({ llmFirstTokenLatencyMs, llmStreamDurationMs, llmClientConsumeMs = 0, llmClientBlockedMs = 0, usage = {} }) {
  const { inputOther = 0, inputCacheRead = 0, inputCacheCreation = 0, output = 0 } = usage;
  return {
    ok: typeof llmStreamDurationMs === 'number',
    firstMs: llmFirstTokenLatencyMs ?? 0,
    streamMs: llmStreamDurationMs ?? 0,
    serverBusyMs: llmClientConsumeMs + llmClientBlockedMs,
    input: inputOther + inputCacheRead + inputCacheCreation,
    cached: inputCacheRead,
    output,
  };
}

function classOf({ name, args }) {
  if (name !== 'Bash') return FILE_TOOLS.has(name) ? 'file tools' : 'other tools';
  return COMMAND_CLASSES.find(([, pattern]) => pattern.test(String(args?.command)))[0];
}

function membersIn(args) {
  return (Array.isArray(args?.items) ? args.items.length : 0) + Object.keys(args?.resume_agent_ids ?? {}).length;
}

async function readServerLog(directory) {
  const names = (await readdir(directory).catch(() => [])).filter((name) => /^kimi-code\.log(?:\.\d+)?$/.test(name));
  const log = { startsAt: Number.POSITIVE_INFINITY, servers: [], waits: [], lines: [], holds: [], freezes: [], kills: [] };
  const entries = [];
  for (const name of names) {
    for await (const line of linesOf(join(directory, name))) {
      const start = line.toString('latin1', 0, 120);
      const at = Date.parse(start.slice(0, 24));
      if (Number.isNaN(at)) continue;
      log.startsAt = Math.min(log.startsAt, at);
      if (LOG_LINES.test(start)) entries.push({ at, text: line.toString('utf8') });
    }
  }
  for (const { at, text } of entries.toSorted((a, b) => a.at - b.at)) addLogEntry(log, at, text);
  return log;
}

function addLogEntry(log, at, text) {
  const number = (field) => {
    const found = new RegExp(`\\b${field}=\\[?(\\d+(?:,\\d+)*)`).exec(text)?.[1];
    return found === undefined ? undefined : Math.min(...found.split(',').map(Number));
  };
  const words = (field, known) => known.filter((word) => new RegExp(`\\b${field}=\\S*${word}`).test(text));
  if (text.includes(' engine.memory ')) {
    const startedAt = number('started_ms');
    if (log.servers.at(-1)?.startedAt !== startedAt) log.servers.push({ startedAt, version: undefined });
    return;
  }
  const server = log.servers.at(-1) ?? { version: undefined };
  const sinceSecond = at < THIRD_UPDATE_NOT_BEFORE ? 'new2' : 'new';
  if (text.includes(' commands of agents get ')) {
    server.version = text.includes(' waitFor=') ? 'new4' : 'new3';
  } else if (text.includes(' commands wait ')) {
    const [wantedCpus, idleCpus, expectedGrowthMb] = ['wantedCpus', 'idleCpus', 'expectedGrowthMb'].map(number);
    if (expectedGrowthMb !== undefined) server.version = 'new4';
    else server.version = wantedCpus === undefined ? 'new1' : idleCpus === undefined ? 'new2' : 'new3';
    log.waits.push({ at, running: number('running'), waiting: number('waiting'), cpus: number('cpus'), wantedCpus, idleCpus, expectedGrowthMb, cpuWaitPercent: number('cpuWaitPercent'), availableMb: number('availableMb') });
  } else if (text.includes(' model requests wait ')) {
    server.version ??= 'new3';
    log.lines.push({ at, atOnce: number('atOnce'), waiting: number('waiting') });
  } else if (text.includes(' is close to a limit')) {
    server.version ??= text.includes('loopBusyPercent=') ? sinceSecond : 'new1';
    log.holds.push({ at, to: undefined, causes: words('checks', ['heap', 'memory', 'subagents', 'loopDelay']) });
  } else if (text.includes(' has room again')) {
    const hold = log.holds.at(-1);
    if (hold !== undefined) hold.to ??= at;
  } else if (text.includes(' did not respond ')) {
    server.version ??= sinceSecond;
    log.freezes.push({ at, count: number('freezes') ?? 1, longestMs: number('longest_ms') ?? 0, causes: words('mostly', ['own_work', 'cpu_wait', 'blocked', 'garbage_collection']) });
  } else if (text.includes(' killed a command ')) {
    log.kills.push({ at });
  }
}

function versionOf({ limit, from }, log) {
  const logged = log.servers.findLast(({ startedAt }) => startedAt <= from)?.version;
  if (limit === undefined) return logged ?? 'old';
  if (limit === Number.POSITIVE_INFINITY) return 'new4';
  if (limit <= LIMIT_BEFORE_THE_UPDATES) return 'old';
  return logged ?? (from < SECOND_UPDATE_MERGED_AT ? 'new1' : 'new');
}

async function swarmsOf({ id, agents }, readers) {
  const timelines = new Map();
  const timelineFor = (agent) => {
    if (!timelines.has(agent)) timelines.set(agent, /^[\w-]+$/.test(agent) ? readers.read(join(agents, agent, 'wire.jsonl')) : Promise.resolve(undefined));
    return timelines.get(agent);
  };
  const swarms = [];
  const parents = new Set(['main']);
  for (const name of parents) {
    const parent = await timelineFor(name);
    for (const [position, call] of (parent?.swarms ?? []).entries()) {
      const spawns = parent.spawns.filter((spawn) => spawn.call === call.call && spawn.at >= call.from && spawn.at <= (call.to ?? Number.POSITIVE_INFINITY));
      if (spawns.length === 0) continue;
      const started = await Promise.all(spawns.map(async (spawn) => ({ ...spawn, timeline: await timelineFor(spawn.agent) })));
      swarms.push({ name: `${id}/${position + 1}`, ...addUp(call, parent, started) });
      for (const { agent, timeline } of started) if (timeline !== undefined && timeline.swarms.length > 0) parents.add(agent);
    }
  }
  return swarms;
}

function addUp(call, parent, started) {
  const endOf = ({ agent, at }) => parent.ends.find((end) => end.agent === agent && end.at >= at);
  const lastSignAt = Math.max(...started.map(({ at, timeline }) => Math.max(at, timeline?.lastAt ?? 0)));
  const resultCameMuchLater = call.to !== undefined && call.to - lastSignAt > CUT_OFF_AFTER_MS && started.some((spawn) => endOf(spawn) === undefined);
  const cutOff = call.to === undefined || resultCameMuchLater;
  const { from } = call;
  const to = cutOff ? Math.max(lastSignAt, from) : call.to;
  const totalMs = to - from;
  const members = started.map((spawn) => memberOf(spawn, endOf(spawn), to));
  const size = Math.max(call.size, members.length);
  const requests = members.flatMap((member) => member.requests);
  const answers = requests.filter(({ ok }) => ok);
  const longAnswers = answers.filter(({ streamMs }) => streamMs >= LONG_ANSWER_MS);
  const tools = members.flatMap((member) => member.tools);
  const commands = tools.filter(({ kind }) => kind === 'command');
  const secondsPerMember = (read) => sum(members, read) / size / 1000;
  const knownEnd = (end) => end ?? to;
  return {
    from,
    cutOff,
    size,
    started: members.length,
    failed: members.filter(({ completed }) => !completed).length,
    model: started[0].model,
    limit: (parent.limits.findLast(({ at }) => at <= from) ?? parent.limits[0])?.most,
    totalMs,
    allStartedMs: Math.max(...members.map((member) => member.from)) - from,
    seconds: {
      ...Object.fromEntries([...ACTIVITIES_BY_RANK, 'other'].map((name) => [name, secondsPerMember(({ spent }) => spent[name])])),
      start: secondsPerMember((member) => member.from - from) + ((size - members.length) * totalMs) / size / 1000,
      done: secondsPerMember((member) => to - member.to),
    },
    atOnce: {
      members: atOnce(members, totalMs),
      requests: atOnce(requests.map((request) => ({ from: request.from, to: knownEnd(request.to) })), totalMs),
      commands: atOnce(commands.map((command) => ({ from: knownEnd(command.to) - command.ms, to: knownEnd(command.to) })), totalMs),
    },
    requests: requests.length,
    commands: commands.length,
    output: sum(answers, ({ output }) => output),
    requestMs: answers.map(({ firstMs, streamMs }) => firstMs + streamMs),
    firstTokenMs: answers.map(({ firstMs }) => firstMs),
    tokensPerSecond: longAnswers.map(({ streamMs, output }) => (output * 1000) / streamMs),
    serverBusyPercent: longAnswers.map(({ streamMs, serverBusyMs }) => Math.min(100, (serverBusyMs * 100) / streamMs)),
    inputTokens: answers.map(({ input }) => input),
    cachedPercent: answers.filter(({ input }) => input > 0).map(({ input, cached }) => (cached * 100) / input),
    toolMs: msByClass(tools),
    turnMs: commands.filter(waitedForItsTurn).map((command) => command.to - command.ms - command.from),
    memberMs: members.map((member) => member.to - member.from),
    lastToEnd: members.toSorted((a, b) => b.to - a.to)[0],
    slowest: members.toSorted((a, b) => b.to - b.from - (a.to - a.from)).slice(0, 5),
    next: untilNextSwarm(call, parent, to),
  };
}

function msByClass(tools) {
  const byClass = new Map();
  for (const tool of tools) {
    if (tool.to === undefined) continue;
    if (!byClass.has(tool.of)) byClass.set(tool.of, []);
    byClass.get(tool.of).push(tool.ms);
  }
  return byClass;
}

function waitedForItsTurn({ from, to, ms }) {
  return to !== undefined && to - ms - from >= NOTABLE_WAIT_MS;
}

function memberOf({ index, at: from, timeline }, end, swarmEndedAt) {
  const to = Math.max(from, Math.min(end?.at ?? swarmEndedAt, swarmEndedAt));
  const whole = timeline ?? emptyTimeline();
  const inThisSwarm = (items) => items.filter((item) => item.from >= from - SPAWN_SLACK_MS && item.from <= to);
  const requests = inThisSwarm(whole.requests);
  const tools = inThisSwarm(whole.tools);
  const turns = inThisSwarm(whole.turns);
  const commands = tools.filter(({ kind }) => kind === 'command');
  const spans = [
    ...requests.flatMap((request) => requestSpans(request, turns, to)),
    ...turns.flatMap((turn, position) => (turn.refused && turn.to !== undefined ? [{ name: 'refused', from: turn.to, to: turns[position + 1]?.from ?? to }] : [])),
    ...inThisSwarm(whole.compactions).map((compaction) => ({ name: 'model', from: compaction.from, to: compaction.to ?? to })),
    ...inThisSwarm(whole.approvals).map((approval) => ({ name: 'approval', ...approval })),
    ...tools.flatMap((tool) => toolSpans(tool, to)),
  ];
  return {
    index,
    from,
    to,
    completed: end?.completed === true,
    requests,
    tools,
    commands: commands.length,
    longestRequestMs: Math.max(0, ...requests.map((request) => (request.to ?? to) - request.from)),
    longestCommandMs: Math.max(0, ...commands.map(({ ms }) => ms)),
    spent: divideTime(spans, from, to),
  };
}

function requestSpans(request, turns, memberEndedAt) {
  const to = request.to ?? memberEndedAt;
  const inRefusedTurn = turns.some((turn) => turn.refused && turn.from <= request.from && (turn.to ?? memberEndedAt) >= to);
  const answerFrom = request.ok ? to - request.firstMs - request.streamMs : inRefusedTurn ? to : request.from;
  if (answerFrom - request.from < NOTABLE_REFUSAL_MS) return [{ name: 'model', from: request.from, to }];
  return [{ name: 'refused', from: request.from, to: answerFrom }, { name: 'model', from: answerFrom, to }];
}

function toolSpans(tool, memberEndedAt) {
  const to = tool.to ?? memberEndedAt;
  const ranFrom = tool.to === undefined ? tool.from : Math.max(tool.from, to - tool.ms);
  return [{ name: tool.kind === 'command' ? 'turn' : 'other', from: tool.from, to: ranFrom }, { name: tool.kind, from: ranFrom, to }];
}

function divideTime(spans, from, to) {
  const spent = Object.fromEntries([...ACTIVITIES_BY_RANK, 'other'].map((name) => [name, 0]));
  const active = { ...spent };
  const changes = spans
    .map((span) => ({ name: span.name, from: Math.max(span.from, from), to: Math.min(span.to, to) }))
    .filter((span) => span.to > span.from)
    .flatMap((span) => [{ at: span.from, name: span.name, by: 1 }, { at: span.to, name: span.name, by: -1 }])
    .toSorted((a, b) => a.at - b.at);
  let last = from;
  for (const { at, name, by } of [...changes, { at: to, name: 'other', by: 0 }]) {
    spent[ACTIVITIES_BY_RANK.find((activity) => active[activity] > 0) ?? 'other'] += at - last;
    last = at;
    active[name] += by;
  }
  return spent;
}

function atOnce(spans, totalMs) {
  const changes = spans.flatMap(({ from, to }) => [[from, 1], [to, -1]]).toSorted(([a, up], [b, down]) => a - b || up - down);
  let now = 0;
  let most = 0;
  for (const [, by] of changes) {
    now += by;
    most = Math.max(most, now);
  }
  return { mean: totalMs === 0 ? 0 : sum(spans, ({ from, to }) => to - from) / totalMs, most };
}

function untilNextSwarm(call, parent, from) {
  const nextAt = parent.swarms.find((other) => other !== call && other.from >= from)?.from;
  const to = nextAt ?? parent.lastAt;
  const msWithin = (spans) => sum(spans, (span) => Math.max(0, Math.min(span.to ?? to, to) - Math.max(span.from, from)));
  return {
    exists: nextAt !== undefined,
    ms: msWithin(parent.turns),
    modelMs: msWithin(parent.requests),
    toolMs: msWithin(parent.tools),
    compactions: parent.compactions.filter((compaction) => compaction.from >= from && compaction.from < to).length,
    firstInput: parent.requests.find((request) => request.from >= from - SPAWN_SLACK_MS)?.input,
  };
}

function sum(items, read) {
  return items.reduce((total, item) => total + read(item), 0);
}

function percentile(values, share) {
  const sorted = values.filter((value) => Number.isFinite(value)).toSorted((a, b) => a - b);
  return sorted.length === 0 ? undefined : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))];
}

function median(values) {
  return percentile(values, 0.5);
}

function print({ swarms, sessions, unreadable, log, last, details, min }) {
  say(`Swarm times, written ${dateOf(Date.now())} (${timeZone()})`);
  say(`Machine: ${availableParallelism()} CPUs, ${gigabytes(totalmem())} GB of memory, ${gigabytes(freemem())} GB of it unused now. Node ${process.version}. ${sessions} sessions with subagents, ${swarms.length} swarms.`);
  if (unreadable > 0) say(`${unreadable} files could not be read.`);
  if (swarms.length === 0) return;
  for (const [version, meaning] of Object.entries(VERSIONS)) if (swarms.some((swarm) => swarm.version === version)) say(`${version}: ${meaning}`);
  printSwarms(swarms, last);
  for (const swarm of newestOfEachVersion(swarms, details)) printSlowest(swarm);
  printComparison(swarms, min, log);
}

function printSwarms(swarms, last) {
  const listed = swarms.slice(-last);
  const models = [...new Set(swarms.map(({ model }) => model))];
  say(`\n== Swarms${listed.length < swarms.length ? `, the last ${listed.length} of ${swarms.length}` : ''} (seconds)\n${LEGEND}`);
  printTable(
    ['swarm', 'date', 'version', 'mdl', 'n', 'total', 'started', 'agents', 'requests', 'commands', 'start', 'model', 'refus', 'cmd', 'turn', 'tool', 'other', 'done', 'req', 'tok', 's/req', 's/cmd', 'next'],
    listed.map((swarm) => [
      swarm.name,
      dateOf(swarm.from),
      swarm.version,
      letterOf(models.indexOf(swarm.model)),
      swarm.started === swarm.size ? swarm.size : `${swarm.started}/${swarm.size}`,
      `${inSeconds(swarm.totalMs)}${swarm.cutOff ? '!' : ''}`,
      inSeconds(swarm.allStartedMs),
      ...['members', 'requests', 'commands'].map((name) => `${short(swarm.atOnce[name].mean)}/${swarm.atOnce[name].most}`),
      ...['start', 'model', 'refused', 'command', 'turn', 'tool'].map((name) => short(swarm.seconds[name])),
      short(swarm.seconds.other + swarm.seconds.approval),
      short(swarm.seconds.done),
      short(swarm.requests / swarm.size),
      short(swarm.output / swarm.size),
      medianAndTail(swarm.requestMs),
      medianAndTail(COMMAND_CLASSES.flatMap(([name]) => swarm.toolMs.get(name) ?? [])),
      swarm.next.exists ? inSeconds(swarm.next.ms) : '-',
    ]),
    4,
  );
  if (listed.some(({ cutOff }) => cutOff)) say('! never ended, for example because the server stopped');
}

function newestOfEachVersion(swarms, count) {
  const versions = Object.keys(VERSIONS).filter((version) => swarms.some((swarm) => swarm.version === version && !swarm.cutOff));
  const each = Math.ceil(count / Math.max(1, versions.length));
  return each === 0 ? [] : versions.flatMap((version) => swarms.filter((swarm) => swarm.version === version && !swarm.cutOff).slice(-each));
}

function printSlowest(swarm) {
  say(`\n== The slowest subagents of ${swarm.name} (${swarm.version}, seconds). The median subagent took ${inSeconds(median(swarm.memberMs))}.`);
  printTable(
    ['subagent', 'took', 'start', 'model', 'refus', 'cmd', 'turn', 'tool', 'other', 'requests', 'longest', 'commands', 'longest'],
    swarm.slowest.map((member) => [
      `#${member.index ?? '?'}`,
      inSeconds(member.to - member.from),
      inSeconds(member.from - swarm.from),
      ...['model', 'refused', 'command', 'turn', 'tool'].map((name) => inSeconds(member.spent[name])),
      inSeconds(member.spent.other + member.spent.approval),
      member.requests.length,
      inSeconds(member.longestRequestMs),
      member.commands,
      inSeconds(member.longestCommandMs),
    ]),
    1,
  );
}

function printComparison(swarms, min, log) {
  const ended = swarms.filter(({ cutOff }) => !cutOff);
  const large = ended.filter(({ size }) => size >= min);
  const compared = large.length === 0 ? ended : large;
  const versions = Object.keys(VERSIONS).filter((version) => compared.some((swarm) => swarm.version === version));
  if (versions.length === 0) return;
  const groups = versions.map((version) => compared.filter((swarm) => swarm.version === version));
  const change = versions.length > 1 ? [`${versions[0]} to ${versions.at(-1)}`] : [];
  say(`\n== Comparison of the swarms${large.length === 0 ? '' : ` with ${min} subagents or more`} that ended (medians, in seconds unless it says otherwise)`);
  const rows = comparisonRows(log)
    .map(([label, read]) => ({ label, values: groups.map(read) }))
    .filter(({ values }) => values.some((value) => value !== undefined));
  printTable(
    ['', ...versions, ...change],
    rows.map(({ label, values }) => [label, ...values.map((value) => (value === undefined ? '-' : short(value))), ...change.map(() => changeIn(values))]),
    1,
  );
  printCauses('New subagents were held back because of', log.holds);
  printCauses('Freezes came mostly from', log.freezes);
}

function comparisonRows(log) {
  const each = (read) => (group) => median(group.map(read));
  const pooled = (read, share = 0.5) => (group) => percentile(group.flatMap(read), share);
  const total = (read) => (group) => sum(group, read);
  const seconds = (read) => (group) => {
    const ms = read(group);
    return ms === undefined ? undefined : ms / 1000;
  };
  const spent = (name) => each((swarm) => swarm.seconds[name]);
  const lastSpent = (name) => seconds(each((swarm) => swarm.lastToEnd.spent[name]));
  const beforeNext = (read) => (group) => median(group.filter(({ next }) => next.exists).map(({ next }) => read(next)));
  const during = (entries, { from, totalMs }) => entries.filter(({ at }) => at >= from && at <= from + totalMs);
  const logged = (read, versionsThatTell = ['new1', 'new2', 'new3', 'new4', 'new']) => (group) => {
    const known = group.filter(({ from, version }) => from >= log.startsAt && versionsThatTell.includes(version));
    return known.length === 0 ? undefined : read(known);
  };
  const waits = (read, share = 0.5) => logged(pooled((swarm) => during(log.waits, swarm).map(read), share));
  const perSwarm = (read, versionsThatTell) => logged((group) => sum(group, read) / group.length, versionsThatTell);
  const heldBackMs = (swarm) => sum(during(log.holds, swarm), ({ at, to }) => Math.min(to ?? Number.POSITIVE_INFINITY, swarm.from + swarm.totalMs) - at);
  const classes = [...COMMAND_CLASSES.map(([name]) => name), 'file tools', 'other tools'];
  return [
    ['swarms (count)', (group) => group.length],
    ['subagents (count)', each(({ size }) => size)],
    ['subagents that did not complete, in all swarms (count)', total(({ failed, size, started }) => failed + size - started)],
    ['TOTAL TIME', seconds(each(({ totalMs }) => totalMs))],
    ['until the last one had started', seconds(each(({ allStartedMs }) => allStartedMs))],
    ['subagents at work at once, average (% of all)', each(({ atOnce: { members }, size }) => (members.mean * 100) / size)],
    ['requests at once, average (count)', each(({ atOnce: { requests } }) => requests.mean)],
    ['commands at once, average (count)', each(({ atOnce: { commands } }) => commands.mean)],
    ['A SUBAGENT: waited to be started', spent('start')],
    ['  waited for the model', spent('model')],
    ['  was refused, paused or in line for the provider', spent('refused')],
    ['  ran commands', spent('command')],
    ['  its commands waited for their turn', spent('turn')],
    ['  ran other tools', spent('tool')],
    ['  anything else', each((swarm) => swarm.seconds.other + swarm.seconds.approval)],
    ['  had finished and waited for the others', spent('done')],
    ['  requests (count)', each((swarm) => swarm.requests / swarm.size)],
    ['  output tokens (count)', each((swarm) => swarm.output / swarm.size)],
    ['  commands (count)', each((swarm) => swarm.commands / swarm.size)],
    ['THE LAST TO FINISH: started after', seconds(each((swarm) => swarm.lastToEnd.from - swarm.from))],
    ['  waited for the model', lastSpent('model')],
    ['  was refused, paused or in line for the provider', lastSpent('refused')],
    ['  ran commands', lastSpent('command')],
    ['  its commands waited for their turn', lastSpent('turn')],
    ['  requests (count)', each((swarm) => swarm.lastToEnd.requests.length)],
    ['ONE REQUEST: median', seconds(pooled(({ requestMs }) => requestMs))],
    ['  90th percentile', seconds(pooled(({ requestMs }) => requestMs, 0.9))],
    ['  until the first token, median', seconds(pooled(({ firstTokenMs }) => firstTokenMs))],
    ['  until the first token, 90th percentile', seconds(pooled(({ firstTokenMs }) => firstTokenMs, 0.9))],
    ['  output tokens per second (count)', pooled(({ tokensPerSecond }) => tokensPerSecond)],
    ['  input tokens (count)', pooled(({ inputTokens }) => inputTokens)],
    ['  of these from the cache (%)', pooled(({ cachedPercent }) => cachedPercent)],
    ['  the server was busy during the answer (% of the time)', pooled(({ serverBusyPercent }) => serverBusyPercent)],
    ['ONE COMMAND: waited for its turn (% of all commands)', (group) => (sum(group, ({ turnMs }) => turnMs.length) * 100) / Math.max(1, sum(group, ({ commands }) => commands))],
    ['  if so, median', seconds(pooled(({ turnMs }) => turnMs))],
    ['  if so, 90th percentile', seconds(pooled(({ turnMs }) => turnMs, 0.9))],
    ...classes.flatMap((name) => {
      const msOf = ({ toolMs }) => toolMs.get(name) ?? [];
      return [
        [`${name.toUpperCase()} (count per subagent)`, (group) => median(group.map((swarm) => msOf(swarm).length / swarm.size).filter((count) => count > 0))],
        ['  took, median', seconds(pooled(msOf))],
        ['  took, 90th percentile', seconds(pooled(msOf, 0.9))],
        ['  took, longest', seconds(pooled(msOf, 1))],
      ];
    }),
    ['THE PARENT UNTIL ITS NEXT SWARM', seconds(beforeNext(({ ms }) => ms))],
    ['  waited for the model', seconds(beforeNext(({ modelMs }) => modelMs))],
    ['  ran tools', seconds(beforeNext(({ toolMs }) => toolMs))],
    ['  input tokens of its first request (count)', beforeNext(({ firstInput }) => firstInput)],
    ['  compactions, after all swarms (count)', total(({ next }) => next.compactions)],
    ['THE SERVER, PER SWARM: started no new subagents for', seconds(perSwarm(heldBackMs))],
    ['  froze for half a second or more (count)', perSwarm((swarm) => sum(during(log.freezes, swarm), ({ count }) => count), ['new2', 'new3', 'new4', 'new'])],
    ['  longest freeze', seconds(logged(pooled((swarm) => [0, ...during(log.freezes, swarm).map(({ longestMs }) => longestMs)], 1), ['new2', 'new3', 'new4', 'new']))],
    ['  commands killed for lack of memory, in all swarms (count)', logged(total((swarm) => during(log.kills, swarm).length))],
    ['WHILE REQUESTS WAITED: the provider took at once, median (count)', logged(pooled((swarm) => during(log.lines, swarm).map(({ atOnce }) => atOnce)), ['new3', 'new4'])],
    ['  others waited, most (count)', logged(pooled((swarm) => during(log.lines, swarm).map(({ waiting }) => waiting), 1), ['new3', 'new4'])],
    ['WHILE COMMANDS WAITED: others ran, median (count)', waits(({ running }) => running)],
    ['  others waited, most (count)', waits(({ waiting }) => waiting, 1)],
    ['  CPUs that the running ones wanted, median (count)', waits(({ wantedCpus }) => wantedCpus)],
    ['  CPUs for commands (count)', waits(({ cpus }) => cpus)],
    ['  of these idle meanwhile, median (count)', waits(({ idleCpus }) => idleCpus)],
    ['  available memory, least (GB)', waits(({ availableMb }) => availableMb / 1024, 0)],
    ['  memory that the running ones were expected to take on top, most (GB)', waits(({ expectedGrowthMb }) => expectedGrowthMb / 1024, 1)],
    ['  the server waited for a CPU, most (% of the time)', waits(({ cpuWaitPercent }) => cpuWaitPercent, 1)],
  ];
}

function changeIn(values) {
  const first = values[0];
  const last = values.at(-1);
  if (first === undefined || last === undefined || Number(short(first)) === 0) return '';
  const percent = Math.round((last / first - 1) * 100);
  return `${percent >= 0 ? '+' : ''}${percent}%`;
}

function printCauses(label, entries) {
  const counts = new Map();
  for (const cause of entries.flatMap((entry) => entry.causes)) counts.set(cause, (counts.get(cause) ?? 0) + 1);
  if (counts.size > 0) say(`${label}: ${[...counts].map(([cause, count]) => `${cause} (${count} times)`).join(', ')}`);
}

function printTable(head, rows, leftColumns) {
  const cells = [head, ...rows].map((row) => row.map(String));
  const widths = head.map((_, column) => Math.max(...cells.map((row) => row[column].length)));
  for (const row of cells) say(row.map((cell, column) => (column < leftColumns ? cell.padEnd(widths[column]) : cell.padStart(widths[column]))).join('  ').trimEnd());
}

function say(text) {
  process.stdout.write(`${text}\n`);
}

function inSeconds(ms) {
  return ms === undefined ? '-' : short(ms / 1000);
}

function medianAndTail(values) {
  return values.length === 0 ? '-' : `${inSeconds(median(values))}/${inSeconds(percentile(values, 0.9))}`;
}

function short(value) {
  return Math.abs(value) >= 10 || Number.isInteger(value) ? String(Math.round(value)) : value.toFixed(1);
}

function gigabytes(bytes) {
  return Math.round(bytes / 1024 ** 3);
}

function letterOf(position) {
  return position < 26 ? String.fromCodePoint(65 + position) : '?';
}

function dateOf(at) {
  return new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString().slice(0, 16).replace('T', ' ');
}

function timeZone() {
  const minutes = -new Date().getTimezoneOffset();
  const digits = (value) => String(value).padStart(2, '0');
  return `UTC${minutes < 0 ? '-' : '+'}${digits(Math.floor(Math.abs(minutes) / 60))}:${digits(Math.abs(minutes) % 60)}`;
}

async function answerReader(path) {
  parentPort.postMessage(await timelineOf(path).catch(() => undefined));
}

if (isMainThread) {
  process.stdout.on('error', () => process.exit());
  await main();
} else parentPort.on('message', (path) => void answerReader(path));
