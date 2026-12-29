import { TASK_OUTPUT_DEFAULT_TAIL_BYTES, type TaskOutputMessage, type TaskState } from '../../../protocol/ws-task';
import type { QueueEventMessage } from '../../../protocol/ws-agent';
import { deltaBytes, FRAME_ENVELOPE_BYTES, isRestoredByPage, mergeFrames } from './conversationFrames';

export interface OutboundFrame {
  readonly type: string;
  readonly session_id?: unknown;
  readonly agent_id?: unknown;
}

export interface ConversationAddress {
  readonly sessionId: string;
  readonly agentId: string;
}

interface QueuedFrame {
  frame: OutboundFrame;
  text: string | undefined;
  bytes: number;
  readonly stream: string | undefined;
}

interface QueuedConversation {
  readonly address: ConversationAddress;
  bytes: number;
}

const AGENT_STATE_FRAMES: ReadonlySet<string> = new Set(['agent', 'context', 'goal', 'todo', 'queue']);

export class OutboundQueue {
  private frames: QueuedFrame[] = [];
  private readonly newest = new Map<string, QueuedFrame>();
  private readonly conversations = new Map<string, QueuedConversation>();
  private readonly behind = new Map<string, ConversationAddress>();
  private queuedBytes = 0;
  private trimAt: number;

  constructor(
    private readonly limitBytes: number,
    private readonly onFallBehind: (conversation: ConversationAddress) => void,
  ) {
    this.trimAt = limitBytes;
  }

  get length(): number {
    return this.frames.length;
  }

  get bytes(): number {
    return this.queuedBytes;
  }

  get hasBehind(): boolean {
    return this.behind.size > 0;
  }

  push(frame: OutboundFrame): void {
    const conversation = isRestoredByPage(frame) ? { sessionId: frame.session_id, agentId: frame.agent_id } : undefined;
    const stream = conversation === undefined ? outputStreamOf(frame) : streamKey('conversation', conversation.sessionId, conversation.agentId);
    if (conversation !== undefined && this.behind.has(stream!)) {
      if (frame.type === 'turns') this.onFallBehind(conversation);
      return;
    }
    const newest = stream === undefined ? undefined : this.newest.get(stream);
    const merged = newest === undefined ? undefined : mergeFrames(newest.frame, frame);
    if (newest !== undefined && merged !== undefined) {
      const added = deltaBytes(frame);
      if (added === undefined) this.resize(newest, merged);
      else this.extend(newest, merged, added - FRAME_ENVELOPE_BYTES);
      return;
    }
    const measured = measure(frame);
    if (measured === undefined) return;
    const queued: QueuedFrame = { frame, ...measured, stream };
    this.frames.push(queued);
    if (stream === undefined) this.newest.clear();
    else this.newest.set(stream, queued);
    if (conversation !== undefined && !this.conversations.has(stream!)) this.conversations.set(stream!, { address: conversation, bytes: 0 });
    this.count(stream, queued.bytes);
  }

  drain(canSend: () => boolean, send: (text: string) => void): void {
    let sent = 0;
    while (sent < this.frames.length && canSend()) {
      const queued = this.frames[sent]!;
      sent += 1;
      this.forget(queued);
      send(queued.text ?? JSON.stringify(queued.frame));
    }
    this.frames.splice(0, sent);
  }

  fit(): void {
    if (this.queuedBytes <= this.limitBytes) return;
    const trim = this.queuedBytes > this.trimAt;
    if (trim) {
      this.trimOutput();
      this.dropSuperseded();
    }
    while (this.queuedBytes > this.limitBytes) {
      const [largest] = [...this.conversations].toSorted(([, a], [, b]) => b.bytes - a.bytes);
      if (largest === undefined) break;
      this.fallBehind(largest[0], largest[1].address);
    }
    if (trim) this.trimAt = Math.max(this.limitBytes, this.queuedBytes + this.limitBytes / 4);
  }

  takeBehind(): ConversationAddress | undefined {
    const [next] = this.behind;
    if (next === undefined) return undefined;
    this.behind.delete(next[0]);
    return next[1];
  }

  clear(): void {
    this.frames = [];
    this.newest.clear();
    this.conversations.clear();
    this.behind.clear();
    this.queuedBytes = 0;
    this.trimAt = this.limitBytes;
  }

  private fallBehind(stream: string, conversation: ConversationAddress): void {
    this.keep((queued) => queued.stream !== stream);
    this.behind.set(stream, conversation);
    this.onFallBehind(conversation);
  }

  private trimOutput(): void {
    const tails = new Map<string, { readonly queued: QueuedFrame; output: TaskOutputMessage; bytes: number }>();
    const joined = new Set<QueuedFrame>();
    for (const queued of this.frames.toReversed()) {
      const output = asOutput(queued.frame);
      if (output === undefined) continue;
      const bytes = Buffer.byteLength(output.text);
      const tail = tails.get(queued.stream!);
      if (tail === undefined) {
        tails.set(queued.stream!, { queued, output, bytes });
        continue;
      }
      joined.add(queued);
      if (tail.bytes >= TASK_OUTPUT_DEFAULT_TAIL_BYTES || output.offset + bytes !== tail.output.offset) continue;
      tail.output = { ...output, text: output.text + tail.output.text };
      tail.bytes += bytes;
    }
    this.keep((queued) => !joined.has(queued));
    for (const { queued, output, bytes } of tails.values()) {
      const text = newestText(output.text, TASK_OUTPUT_DEFAULT_TAIL_BYTES);
      const newest: TaskOutputMessage = { ...output, offset: output.offset + bytes - Buffer.byteLength(text), text };
      this.resize(queued, newest);
    }
  }

  private dropSuperseded(): void {
    const newest = new Map<string, QueuedFrame>();
    const kept = new Set<QueuedFrame>();
    for (const queued of this.frames.toReversed()) {
      const subject = subjectOf(queued.frame);
      const later = subject === undefined ? undefined : newest.get(subject);
      if (later !== undefined && replaces(later.frame, queued.frame)) {
        const canceled = [...canceledPrompts(queued.frame), ...canceledPrompts(later.frame)];
        if (canceled.length > 0) this.resize(later, { ...later.frame, canceled_prompt_ids: canceled } as OutboundFrame);
        continue;
      }
      if (subject !== undefined) newest.set(subject, queued);
      kept.add(queued);
    }
    this.keep((queued) => kept.has(queued));
  }

  private keep(wanted: (queued: QueuedFrame) => boolean): void {
    this.frames = this.frames.filter((queued) => {
      if (wanted(queued)) return true;
      this.forget(queued);
      return false;
    });
  }

  private forget(queued: QueuedFrame): void {
    this.count(queued.stream, -queued.bytes);
    if (queued.stream !== undefined && this.newest.get(queued.stream) === queued) this.newest.delete(queued.stream);
  }

  private extend(queued: QueuedFrame, frame: OutboundFrame, bytes: number): void {
    this.count(queued.stream, bytes);
    queued.frame = frame;
    queued.bytes += bytes;
  }

  private resize(queued: QueuedFrame, frame: OutboundFrame): void {
    const measured = measure(frame);
    if (measured === undefined) return;
    this.count(queued.stream, measured.bytes - queued.bytes);
    queued.frame = frame;
    queued.text = measured.text;
    queued.bytes = measured.bytes;
  }

  private count(stream: string | undefined, bytes: number): void {
    this.queuedBytes += bytes;
    const conversation = stream === undefined ? undefined : this.conversations.get(stream);
    if (conversation === undefined) return;
    conversation.bytes += bytes;
    if (conversation.bytes <= 0) this.conversations.delete(stream!);
  }
}

function measure(frame: OutboundFrame): Pick<QueuedFrame, 'text' | 'bytes'> | undefined {
  const bytes = deltaBytes(frame);
  if (bytes !== undefined) return { text: undefined, bytes };
  try {
    const text = JSON.stringify(frame);
    return { text, bytes: Buffer.byteLength(text) };
  } catch {
    return undefined;
  }
}

function streamKey(...parts: readonly string[]): string {
  return parts.join('\u0000');
}

function asOutput(frame: OutboundFrame): TaskOutputMessage | undefined {
  return frame.type === 'task.output' ? (frame as TaskOutputMessage) : undefined;
}

function outputStreamOf(frame: OutboundFrame): string | undefined {
  const output = asOutput(frame);
  return output === undefined ? undefined : streamKey('output', output.session_id, output.agent_id, output.task_id);
}

function newestText(text: string, limitBytes: number): string {
  const bytes = Buffer.from(text);
  let start = Math.max(0, bytes.byteLength - limitBytes);
  if (start === 0) return text;
  while (start < bytes.byteLength && (bytes[start]! & 0xc0) === 0x80) start += 1;
  return bytes.toString('utf8', start);
}

function subjectOf(frame: OutboundFrame): string | undefined {
  if (AGENT_STATE_FRAMES.has(frame.type)) return streamKey(frame.type, String(frame.session_id), String(frame.agent_id));
  if (frame.type !== 'task') return undefined;
  const task = frame as OutboundFrame & TaskState;
  return streamKey('task', String(frame.session_id), String(frame.agent_id), task.task_id, task.parent_tool_call_id ?? '');
}

function replaces(later: OutboundFrame, earlier: OutboundFrame): boolean {
  return later.type !== 'task' || (later as OutboundFrame & TaskState).status === 'ended' || (earlier as OutboundFrame & TaskState).status !== 'ended';
}

function canceledPrompts(frame: OutboundFrame): readonly string[] {
  return frame.type === 'queue' ? (frame as OutboundFrame & QueueEventMessage).canceled_prompt_ids ?? [] : [];
}
