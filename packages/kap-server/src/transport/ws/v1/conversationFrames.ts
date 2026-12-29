import type { ConversationMessage } from '../../../protocol/conversation';
import type { FeedEvent } from '../../../services/conversation/conversationFeed';
import type { ModelContextMessage } from '../../../services/conversation/modelContext';

type ConversationFrame = ConversationMessage | ModelContextMessage;

const RESTORED_BY_PAGE: Readonly<Record<ConversationFrame['type'], boolean>> = {
  turns: true,
  'turns.removed': true,
  'turns.failed': false,
  'turn.started': true,
  'turn.updated': true,
  'turn.ended': true,
  'item.started': true,
  'item.updated': true,
  'item.ended': true,
  'item.delta': true,
  'item.removed': true,
  'model_context.snapshot': true,
  notice: false,
};

export const FRAME_ENVELOPE_BYTES = 256;

export function isRestoredByPage(frame: { readonly type: string }): frame is ConversationFrame {
  return Object.hasOwn(RESTORED_BY_PAGE, frame.type) && RESTORED_BY_PAGE[frame.type as ConversationFrame['type']];
}

export function mergeFrames<T extends { readonly type: string }>(earlier: T, later: T): T | undefined;
export function mergeFrames(earlier: ConversationFrame | FeedEvent, later: ConversationFrame | FeedEvent): ConversationFrame | FeedEvent | undefined {
  if (earlier.type === 'item.delta' && later.type === 'item.delta') {
    if (!sameItem(earlier, later) || earlier.field !== later.field) return undefined;
    return { ...later, delta: earlier.delta + later.delta };
  }
  if (earlier.type === 'item.updated' && later.type === 'item.updated' && sameItem(earlier, later)) {
    return { ...later, set: { ...earlier.set, ...definedFields(later.set) } };
  }
  return undefined;
}

export function deltaBytes(frame: { readonly type: string; readonly delta?: unknown }): number | undefined {
  return frame.type === 'item.delta' && typeof frame.delta === 'string'
    ? FRAME_ENVELOPE_BYTES + Buffer.byteLength(frame.delta)
    : undefined;
}

export class PendingEvents {
  private events: FeedEvent[] = [];
  private bytes = 0;
  private dropped = false;

  constructor(private readonly limitBytes: number) {}

  get overflowed(): boolean {
    return this.dropped;
  }

  push(event: FeedEvent): void {
    if (this.dropped && isRestoredByPage(event)) return;
    const last = this.events.at(-1);
    const merged = last === undefined ? undefined : mergeFrames(last, event);
    if (merged === undefined) this.events.push(event);
    else this.events[this.events.length - 1] = merged;
    this.bytes += (deltaBytes(event) ?? Buffer.byteLength(JSON.stringify(event))) - (merged === undefined ? 0 : FRAME_ENVELOPE_BYTES);
    if (this.dropped || this.bytes <= this.limitBytes) return;
    this.dropped = true;
    this.events = this.events.filter((candidate) => !isRestoredByPage(candidate));
  }

  take(): readonly FeedEvent[] {
    return this.events;
  }
}

function definedFields<T extends object>(set: T): Partial<T> {
  return Object.fromEntries(Object.entries(set).filter(([, value]) => value !== undefined)) as Partial<T>;
}

function sameItem(a: { readonly turn_id: string; readonly item_id: string }, b: { readonly turn_id: string; readonly item_id: string }): boolean {
  return a.turn_id === b.turn_id && a.item_id === b.item_id;
}
