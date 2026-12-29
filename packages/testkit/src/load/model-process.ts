import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { monitorEventLoopDelay } from 'node:perf_hooks';

import type { LoadModelCommand, LoadModelMember, LoadModelRateLimit, LoadModelReply, LoadModelSpec, LoadModelStats } from '#/load/model';
import { answerReply, mainAt, mainReply, memberAt, memberItem, memberReply, type MemberTag, type ModelMessage, type ReplyFrames } from '#/load/swarm-script';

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
  contextBytes: number;
  nextStep: number;
}

interface Stream {
  readonly response: ServerResponse;
  readonly reply: ReplyFrames;
  readonly member: MemberRecord | undefined;
  readonly step: number;
  next: number;
  dueAt: number;
}

const TICK_MS = 5;
const BYTES_PER_TOKEN = 4;

const spec = JSON.parse(process.argv[2] ?? '{}') as LoadModelSpec;
const members = new Map<string, MemberRecord>();
const streams = new Set<Stream>();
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

const now = (): number => performance.timeOrigin + performance.now();

const server = createServer((request, response) => {
  void answer(request, response).catch((error: unknown) => {
    if (response.headersSent) response.destroy();
    else fail(response, 400, `swarm load model: ${String(error)}`);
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
  const messages = (JSON.parse(body.toString('utf8')) as { readonly messages: readonly ModelMessage[] }).messages;
  const role = roleOf(request);
  if (role === 'main') {
    mainRequests += 1;
    const main = mainAt(messages);
    if (main?.result !== undefined) mainResults.push(main.result);
    stream(response, main === undefined ? answerReply('Ready.') : mainReply(main.plan, main.result, `main_${mainRequests}`), undefined, 0);
    return;
  }
  const at = memberAt(messages);
  if (at === undefined) {
    otherRequests += 1;
    stream(response, answerReply('Ready.'), undefined, 0);
    return;
  }
  const member = recordOf(at.tag);
  member.requests += 1;
  member.contextBytes = body.byteLength;
  memberRequests.push([now(), body.byteLength]);
  if (at.step < member.nextStep) member.repeated += 1;
  if (limited()) {
    member.rateLimited += 1;
    fail(response, 429, 'The engine is currently overloaded, please try again later');
    return;
  }
  stream(response, memberReply(at.tag, at.step, spec.member, Math.ceil(body.byteLength / BYTES_PER_TOKEN)), member, at.step);
}

function roleOf(request: IncomingMessage): string {
  const header = request.headers['x-msh-client-metadata'];
  if (typeof header !== 'string') return 'main';
  const role = (JSON.parse(header) as { readonly agent_role?: unknown }).agent_role;
  return typeof role === 'string' ? role : 'main';
}

function recordOf(tag: MemberTag): MemberRecord {
  const item = memberItem(tag.round, tag.index);
  const key = `${item}#${tag.pass}`;
  const existing = members.get(key);
  if (existing !== undefined) return existing;
  const at = now();
  const record: MemberRecord = { item, pass: tag.pass, firstRequestAt: at, lastEventAt: at, requests: 0, reports: 0, aborted: 0, rateLimited: 0, repeated: 0, contextBytes: 0, nextStep: 0 };
  members.set(key, record);
  return record;
}

function limited(): boolean {
  if (rateLimit === undefined) return false;
  if (rateLimit.maxStreams !== undefined) return streams.size >= rateLimit.maxStreams;
  const since = now() - rateLimitFrom;
  return since >= 0 && since < (rateLimit.forMs ?? Number.POSITIVE_INFINITY);
}

function fail(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ error: { message, type: status === 429 ? 'rate_limit_reached_error' : 'invalid_request_error' } }));
}

function stream(response: ServerResponse, reply: ReplyFrames, member: MemberRecord | undefined, step: number): void {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
  response.flushHeaders();
  const entry: Stream = { response, reply, member, step, next: 0, dueAt: performance.now() + reply.firstFrameMs };
  streams.add(entry);
  peakStreams = Math.max(peakStreams, streams.size);
  response.once('close', () => {
    if (!streams.delete(entry) || member === undefined) return;
    member.aborted += 1;
    member.lastEventAt = now();
  });
}

const timer = setInterval(() => {
  const at = performance.now();
  for (const entry of streams) {
    if (entry.dueAt > at) continue;
    const { frames, intervalMs, report } = entry.reply;
    const due = intervalMs <= 0 ? frames.length - entry.next : Math.min(frames.length - entry.next, 1 + Math.floor((at - entry.dueAt) / intervalMs));
    entry.response.write(due === 1 ? frames[entry.next]! : frames.slice(entry.next, entry.next + due).join(''));
    entry.next += due;
    entry.dueAt += due * intervalMs;
    deltas += due;
    if (entry.next < frames.length) continue;
    streams.delete(entry);
    entry.response.end();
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
    peakStreams,
    mainResults,
    memberRequests,
    loopDelayMs: { p50: delay.percentile(50) / 1e6, p99: delay.percentile(99) / 1e6, max: delay.max / 1e6 },
    cpuMs: (process.cpuUsage().user + process.cpuUsage().system) / 1_000,
    members: [...members.values()].map(({ nextStep: _nextStep, ...member }): LoadModelMember => member),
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
