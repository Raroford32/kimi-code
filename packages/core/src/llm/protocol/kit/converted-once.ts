import type { Message } from '#/llm/message';
import { memoizeByIdentity } from '#/utils/memo';

import type { LlmModule } from '../protocol';

interface ConvertedMessage<TNative> {
  readonly contextKey: string;
  readonly native: readonly TNative[];
}

export function convertedOnce<TOptions, TContext extends object, TNative>(
  contextOf: (module: LlmModule<TOptions>) => TContext,
  convert: (message: Message, context: TContext) => readonly TNative[],
): (message: Message, module: LlmModule<TOptions>) => readonly TNative[] {
  const contextOfModule = memoizeByIdentity((module: LlmModule<TOptions>) => {
    const context = contextOf(module);
    return { context, key: JSON.stringify(context) };
  });
  const converted = new WeakMap<Message, ConvertedMessage<TNative>>();
  return (message, module) => {
    const { context, key } = contextOfModule(module);
    const known = converted.get(message);
    if (known?.contextKey === key) return known.native;
    const native = convert(message, context);
    converted.set(message, { contextKey: key, native });
    return native;
  };
}
