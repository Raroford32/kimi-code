import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { monitorEventLoopDelay } from 'node:perf_hooks';

import type { LoadModelCommand, LoadModelMember, LoadModelRateLimit, LoadModelReply, LoadModelSpec, LoadModelStats } from '#/load/model';
import { answerReply, mainAt, mainReply, memberAt, memberItem, memberReply, type MemberTag, type ReplyFrames } from '#/load/swarm-script';
import type { ProtocolCodec } from '#/model/protocols/codec';
import { asRecord } from '#/model/protocols/json';
import { codecForPath } from '#/model/protocols/registry';
import type { ErrorSpec } from '#/model/types';

interface MemberRecord {
  readonly item: string;
  readonly pass: number;
  firstRequestAt: number;
  lastEventAt: number;
  requests: number;
  reports: number;
  aborted: number;
  rateLimited: number;
  repeated: number;
  sentAgain: number;
  contextBytes: number;
  nextStep: number;
  askedStep: number;
}

interface Stream {
  readonly response: ServerResponse;
  readonly reply: ReplyFrames;
  readonly member: MemberRecord | undefined;
  readonly step: number;
  readonly since: number;
  next: number;
  dueAt: number | undefined;
}

const TICK_MS = 5;
const BYTES_PER_TOKEN = 4;
const OUTPUT_LIMITS = ['max_tokens', 'max_completion_tokens', 'max_output_tokens', 'maxOutputTokens'];

const spec = JSON.parse(process.argv[2] ?? '{}') as LoadModelSpec;
const members = new Map<string, MemberRecord>();
const streams = new Set<Stream>();
const outputLimits = new Map<string, number>();
const mainResults: string[] = [];
const memberRequests: (readonly [at: number, bytes: number])[] = [];
const delay = monitorEventLoopDelay({ resolution: 10 });
let rateLimit: LoadModelRateLimit | undefined;
let rateLimitFrom = 0;
let requests = 0;
let mainRequests = 0;
let otherRequests = 0;
let peakStreams = 0;
let deltas = 0;
let requestBytes = 0;
let largestRequest = 0;
let longestWaitMs = 0;
let refusedLimits = 0;

const now = (): number => performance.timeOrigin + performance.now();

const server = createServer((request, response) => {
  void answer(request, response).catch((error: unknown) => {
    if (response.headersSent) response.destroy();
    else response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: `swarm load model: ${String(error)}` } }));
  });
});
server.keepAliveTimeout = 120_000;

async function answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method === 'GET') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ object: 'list', data: [{ id: 'testkit-model', object: 'model', created: 0, owned_by: 'testkit' }] }));
    return;
  }
  const chunks: Buffer[] = [];
  for await (const piece of request) chunks.push(piece as Buffer);
  const body = Buffer.concat(chunks);
  requests += 1;
  requestBytes += body.byteLength;
  largestRequest = Math.max(largestRequest, body.byteLength);
  const path = request.url ?? '/';
  const codec = codecForPath(path.split('?')[0]!);
  if (codec === undefined) {
    response.writeHead(404).end();
    return;
  }
  const json: unknown = JSON.parse(body.toString('utf8'));
  const { messages } = codec.parseRequest(json, path);
  const main = mainAt(messages);
  const limit = outputLimitIn(json);
  const promptTokens = Math.ceil(body.byteLength / BYTES_PER_TOKEN);
  if (spec.strictWindow !== undefined && promptTokens + (limit ?? 0) > spec.strictWindow) {
    refusedLimits += 1;
    fail(response, codec, { status: 400, message: `This model's maximum context length is ${spec.strictWindow} tokens. However, you requested ${promptTokens + (limit ?? 0)} tokens (${promptTokens} in the messages, ${limit ?? 0} in the completion). Please reduce the length of the messages or completion.` });
    return;
  }
  if (main !== undefined) {
    mainRequests += 1;
    countOutputLimit('main', json);
    if (main.result !== undefined) mainResults.push(main.result);
    stream(response, mainReply(codec, main.plan, main.result, `main_${mainRequests}`), undefined, 0);
    return;
  }
  const at = memberAt(messages);
  if (at === undefined) {
    otherRequests += 1;
    countOutputLimit('other', json);
    stream(response, answerReply(codec, 'Ready.'), undefined, 0);
    return;
  }
  const member = recordOf(at.tag);
  member.requests += 1;
  member.contextBytes = body.byteLength;
  memberRequests.push([now(), body.byteLength]);
  countOutputLimit('member', json);
  if (at.step < member.nextStep) member.repeated += 1;
  if (limited()) {
    member.rateLimited += 1;
    const full = rateLimit?.status === 503 ? { status: 503, message: 'The request queue is full.' } : { status: 429, message: 'The engine is currently overloaded, please try again later', type: 'rate_limit_reached_error' };
    fail(response, codec, full);
    return;
  }
  if (at.step <= member.askedStep) member.sentAgain += 1;
  member.askedStep = Math.max(member.askedStep, at.step);
  stream(response, memberReply(codec, at.tag, at.step, spec.member, promptTokens), member, at.step);
}

function requestFields(body: unknown): Readonly<Record<string, unknown>> {
  return { ...asRecord(body), ...asRecord(asRecord(body)['generationConfig']) };
}

function outputLimitIn(body: unknown): number | undefined {
  const fields = requestFields(body);
  return OUTPUT_LIMITS.map((name) => fields[name]).find((value) => typeof value === 'number');
}

function countOutputLimit(role: string, body: unknown): void {
  const fields = requestFields(body);
  const sent = OUTPUT_LIMITS.filter((name) => fields[name] !== undefined).map((name) => `${name}=${String(fields[name])}`);
  const label = `${role} ${sent.length === 0 ? 'none' : sent.join(' ')}`;
  outputLimits.set(label, (outputLimits.get(label) ?? 0) + 1);
}

function recordOf(tag: MemberTag): MemberRecord {
  const item = memberItem(tag.round, tag.index);
  const key = `${item}#${tag.pass}`;
  const existing = members.get(key);
  if (existing !== undefined) return existing;
  const at = now();
  const record: MemberRecord = { item, pass: tag.pass, firstRequestAt: at, lastEventAt: at, requests: 0, reports: 0, aborted: 0, rateLimited: 0, repeated: 0, sentAgain: 0, contextBytes: 0, nextStep: 0, askedStep: -1 };
  members.set(key, record);
  return record;
}

function limited(): boolean {
  if (rateLimit === undefined) return false;
  if (rateLimit.maxStreams !== undefined) return streams.size >= rateLimit.maxStreams;
  const since = now() - rateLimitFrom;
  return since >= 0 && since < (rateLimit.forMs ?? Number.POSITIVE_INFINITY);
}

function fail(response: ServerResponse, codec: ProtocolCodec, error: ErrorSpec): void {
  const { status, headers, body } = codec.encodeError(error);
  response.writeHead(status, headers);
  response.end(body);
}

function stream(response: ServerResponse, reply: ReplyFrames, member: MemberRecord | undefined, step: number): void {
  const entry: Stream = { response, reply, member, step, since: performance.now(), next: 0, dueAt: undefined };
  streams.add(entry);
  peakStreams = Math.max(peakStreams, streams.size);
  if (spec.headersSent !== 'with-first-token') answerHead(response);
  response.once('close', () => {
    if (!streams.delete(entry)) return;
    workOnNext();
    if (member === undefined) return;
    member.aborted += 1;
    member.lastEventAt = now();
  });
  workOnNext();
}

function answerHead(response: ServerResponse): void {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
  response.flushHeaders();
}

function working(): number {
  return [...streams].filter(({ dueAt }) => dueAt !== undefined).length;
}

function goAway(ms: number): void {
  const { port } = server.address() as AddressInfo;
  server.close();
  server.closeAllConnections();
  setTimeout(() => server.listen(port, '127.0.0.1'), ms);
}

function workOnNext(): void {
  let free = (spec.worksOnAtOnce ?? Number.POSITIVE_INFINITY) - working();
  for (const entry of streams) {
    if (free <= 0) return;
    if (entry.dueAt !== undefined) continue;
    entry.dueAt = performance.now() + entry.reply.firstFrameMs;
    free -= 1;
  }
}

const timer = setInterval(() => {
  const at = performance.now();
  for (const entry of streams) {
    if (entry.dueAt === undefined || entry.dueAt > at) continue;
    const { frames, intervalMs, report } = entry.reply;
    if (entry.next === 0) {
      longestWaitMs = Math.max(longestWaitMs, at - entry.since);
      if (!entry.response.headersSent) answerHead(entry.response);
    }
    const due = intervalMs <= 0 ? frames.length - entry.next : Math.min(frames.length - entry.next, 1 + Math.floor((at - entry.dueAt) / intervalMs));
    entry.response.write(due === 1 ? frames[entry.next]! : frames.slice(entry.next, entry.next + due).join(''));
    entry.next += due;
    entry.dueAt += due * intervalMs;
    deltas += due;
    if (entry.next < frames.length) continue;
    streams.delete(entry);
    entry.response.end();
    workOnNext();
    const { member } = entry;
    if (member === undefined) continue;
    member.lastEventAt = now();
    member.nextStep = Math.max(member.nextStep, entry.step + 1);
    if (report) member.reports += 1;
  }
}, TICK_MS);

function stats(): LoadModelStats {
  return {
    at: now(),
    requests,
    mainRequests,
    otherRequests,
    requestBytes,
    largestRequest,
    deltas,
    activeStreams: streams.size,
    working: working(),
    peakStreams,
    outputLimits: Object.fromEntries(outputLimits),
    refusedLimits,
    longestWaitMs,
    mainResults,
    memberRequests,
    loopDelayMs: { p50: delay.percentile(50) / 1e6, p99: delay.percentile(99) / 1e6, max: delay.max / 1e6 },
    cpuMs: (process.cpuUsage().user + process.cpuUsage().system) / 1_000,
    members: [...members.values()].map(({ nextStep: _nextStep, askedStep: _askedStep, ...member }): LoadModelMember => member),
  };
}

process.on('message', (command: LoadModelCommand) => {
  let result: LoadModelStats | null = null;
  switch (command.type) {
    case 'stats':
      result = stats();
      break;
    case 'rate-limit':
      rateLimit = command.limit;
      rateLimitFrom = now();
      break;
    case 'outage':
      goAway(command.forMs);
      break;
    default: {
      const unknown: never = command;
      throw new Error(`Unknown load model command: ${JSON.stringify(unknown)}`);
    }
  }
  process.send?.({ id: command.id, result } satisfies LoadModelReply);
});
process.on('SIGINT', () => undefined);
process.on('disconnect', () => {
  clearInterval(timer);
  process.exit(0);
});
delay.enable();
server.listen(0, '127.0.0.1', () => {
  process.send?.({ id: 0, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } satisfies LoadModelReply);
});
