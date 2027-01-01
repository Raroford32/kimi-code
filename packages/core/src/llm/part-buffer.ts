import { mergeInPlace, type StreamedMessagePart } from '#/llm/message';

const PAUSE_BETWEEN_DELIVERIES_MS = 50;

export interface PartBuffer {
  readonly push: (part: StreamedMessagePart) => void;
  readonly flush: () => void;
}

function grow(target: StreamedMessagePart, source: StreamedMessagePart): boolean {
  if (target.type === 'tool_call_part' && source.type === 'tool_call_part') {
    if (target.index !== source.index || target.toolCallId !== source.toolCallId) return false;
    if (source.argumentsPart !== null) target.argumentsPart = (target.argumentsPart ?? '') + source.argumentsPart;
    return true;
  }
  return target.type === source.type && mergeInPlace(target, source);
}

export function createPartBuffer(deliver: (part: StreamedMessagePart) => void): PartBuffer {
  let waiting: StreamedMessagePart | undefined;
  let pause: NodeJS.Timeout | undefined;
  let deliveryFailure: { readonly error: unknown } | undefined;
  const flush = (): void => {
    const part = waiting;
    const failure = deliveryFailure;
    waiting = undefined;
    deliveryFailure = undefined;
    if (failure !== undefined) throw failure.error;
    if (part !== undefined) deliver(part);
  };
  const startPause = (): void => {
    pause = setTimeout(() => {
      pause = undefined;
      if (waiting === undefined) return;
      startPause();
      try {
        flush();
      } catch (error) {
        deliveryFailure = { error };
      }
    }, PAUSE_BETWEEN_DELIVERIES_MS);
  };
  return {
    push: (part) => {
      if (waiting !== undefined && grow(waiting, part)) return;
      flush();
      if (pause === undefined) {
        startPause();
        deliver(part);
        return;
      }
      waiting = { ...part };
    },
    flush,
  };
}
