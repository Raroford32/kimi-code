import { CoreLoopEvent, type IDisposable, type IEventBus } from '@moonshot-ai/agent-core-v2';
import type { StreamedMessagePart, ToolCall } from '@moonshot-ai/core/llm/message';
import type { LoopEmitted } from '@moonshot-ai/core/loop/index';

type DeltaPart = Extract<LoopEmitted, { type: 'llm.delta.part' }>;
type BackoffRetry = Extract<LoopEmitted, { type: 'llm.retry'; reason: 'backoff' }>;

export interface StreamedPart {
  readonly block?: number;
  readonly part: StreamedMessagePart;
  readonly startedAt: number;
}

interface PartStream {
  readonly kind: 'text' | 'think' | 'function';
  readonly block?: number;
  readonly call?: Pick<ToolCall, 'id' | 'name'>;
  readonly startedAt: number;
  text: string;
}

export class LiveStep implements IDisposable {
  private readonly streams = new Map<number | string, PartStream>();
  private readonly subscription: IDisposable;
  private current: { readonly turnId: number; readonly step: number } | undefined;
  private pendingRetry: BackoffRetry | undefined;

  constructor(bus: IEventBus) {
    this.subscription = bus.subscribe(CoreLoopEvent, ({ event }) => { this.observe(event); });
  }

  get position(): { readonly turnId: number; readonly step: number } | undefined {
    return this.streams.size === 0 ? undefined : this.current;
  }

  get retry(): BackoffRetry | undefined {
    return this.pendingRetry;
  }

  parts(): readonly StreamedPart[] {
    return [...this.streams.values()].map(({ kind, block, call, startedAt, text }) => ({
      block,
      startedAt,
      part: call !== undefined
        ? { type: 'function', ...call, arguments: text }
        : kind === 'think' ? { type: 'think', think: text } : { type: 'text', text },
    }));
  }

  dispose(): void {
    this.subscription.dispose();
    this.reset();
  }

  private observe(event: LoopEmitted): void {
    if (event.type === 'llm.delta.part') {
      this.add(event);
    } else if (event.type === 'llm.requested') {
      this.pendingRetry = undefined;
    } else if (event.type === 'llm.retry') {
      this.reset();
      if (event.reason === 'backoff') this.pendingRetry = event;
    } else if (event.type === 'message.appended' && event.source === 'llm') {
      for (const [key, stream] of this.streams) if (stream.call === undefined) this.streams.delete(key);
    } else if (event.type === 'tool.started') {
      this.streams.delete(event.toolCall.id);
    } else if (event.type === 'step.started' || event.type === 'step.ended' || event.type === 'turn.ended') {
      this.reset();
    }
  }

  private add({ turnId, step, block, part }: DeltaPart): void {
    if (this.current?.turnId !== turnId || this.current.step !== step) {
      this.streams.clear();
      this.current = { turnId, step };
    }
    if (part.type === 'text') {
      if (block !== undefined) this.grow(block, 'text', part.text, block);
    } else if (part.type === 'think') {
      if (block !== undefined && part.hidden !== true) this.grow(block, 'think', part.think, block);
    } else if (part.type === 'function') {
      this.grow(part.id, 'function', part.arguments ?? '', undefined, { id: part.id, name: part.name });
    } else if (part.type === 'tool_call_part' && part.toolCallId !== undefined && this.streams.has(part.toolCallId)) {
      this.grow(part.toolCallId, 'function', part.argumentsPart ?? '');
    }
  }

  private grow(key: number | string, kind: PartStream['kind'], text: string, block?: number, call?: PartStream['call']): void {
    const stream = this.streams.get(key);
    if (stream === undefined) this.streams.set(key, { kind, block, call, startedAt: Date.now(), text });
    else if (stream.kind === kind) stream.text += text;
  }

  private reset(): void {
    this.streams.clear();
    this.pendingRetry = undefined;
  }
}
