import type { ContentPart, ToolCall } from '#/llm/message';
import { ResultExcerpt, shapeLines, type ResultTextLimits, type RetainedText } from '#/tool/result-excerpt';
import { sliceOnCodePointBoundary } from '#/utils/code-points';

export const DEFAULT_TOOL_RESULT_MAX_CHARS = 50_000;

export const DEFAULT_TOOL_RESULT_MAX_RETAINED_CHARS = 10_000_000;

export const DEFAULT_TOOL_RESULT_MAX_LINE_CHARS = 2_000;

export const DEFAULT_TOOL_RESULT_LIMITS: ResultTextLimits = {
  maxChars: DEFAULT_TOOL_RESULT_MAX_CHARS,
  maxLineChars: DEFAULT_TOOL_RESULT_MAX_LINE_CHARS,
  maxRetainedChars: DEFAULT_TOOL_RESULT_MAX_RETAINED_CHARS,
};

export type ToolResultBody = string | ContentPart[];

export interface ToolResultSpill {
  readonly outputPath?: string;
  readonly totalChars?: number;
  readonly separateNotice?: string;
  readonly suffix?: string;
  readonly excerpt?: ResultExcerpt;
  readonly readWhole?: () => Promise<string | undefined>;
}

export interface ToolResultLimitContext {
  readonly call: Pick<ToolCall, 'id' | 'name'>;
  readonly spill?: ToolResultSpill;
  readonly preserve: (text: string) => Promise<string | undefined>;
}

export interface ToolResultLimit {
  readonly body: ToolResultBody;
  readonly truncated: boolean;
}

export interface ToolResultLimiter {
  limit(body: ToolResultBody, context: ToolResultLimitContext): ToolResultLimit | Promise<ToolResultLimit>;
}

export interface BoundedResultOptions {
  readonly maxChars?: number;
  readonly maxLineChars?: number;
  readonly maxRetainedChars?: number;
  readonly nextStep?: string;
}

export const unboundedResult: ToolResultLimiter = {
  limit: (body) => ({ body, truncated: false }),
};

export function boundedResult(options: BoundedResultOptions = {}): ToolResultLimiter {
  const limits: ResultTextLimits = {
    maxChars: options.maxChars ?? DEFAULT_TOOL_RESULT_MAX_CHARS,
    maxLineChars: options.maxLineChars ?? DEFAULT_TOOL_RESULT_MAX_LINE_CHARS,
    maxRetainedChars: options.maxRetainedChars ?? DEFAULT_TOOL_RESULT_MAX_RETAINED_CHARS,
  };
  const { maxChars, maxLineChars, maxRetainedChars } = limits;
  const nextStep = options.nextStep;
  return {
    limit: async (body, context) => {
      const { call, spill } = context;
      const rawText = bodyText(body);
      const excerpt = spill?.excerpt !== undefined && rawText.startsWith(spill.excerpt.body) ? spill.excerpt : undefined;
      if (excerpt === undefined && rawText.length <= maxChars) return { body, truncated: false };

      const added = excerpt === undefined ? '' : rawText.slice(excerpt.body.length);
      const text = excerpt?.followedBy(added) ?? ResultExcerpt.of(rawText, limits);
      const measured = text.measure();
      const { retained } = measured;
      const shaped = typeof body === 'string' ? shapedText(measured.shaped) : shapeParts(body, maxLineChars);
      const totalChars = spill?.totalChars ?? text.length;
      const suffix = spill?.suffix ?? '';

      const outputPath = spill?.outputPath ?? await preserveSafely(context, async () => {
        const whole = excerpt === undefined ? rawText : await spill?.readWhole?.();
        return whole === undefined ? undefined : sliceOnCodePointBoundary(whole + added, maxRetainedChars);
      });
      const keepInline = outputPath !== undefined && shaped.textChars <= maxChars;
      const remaining = keepInline ? dropInlineSuffixLines(suffix, bodyText(shaped.body)) : suffix;
      const footer = [spill?.separateNotice, remaining].filter(Boolean).join('\n');
      if (outputPath === undefined) {
        const fallback = renderUnpersisted(call, retained, totalChars, maxChars, footer);
        return { body: mergePointer(shaped.body, fallback), truncated: true };
      }
      const preservedChars = spill?.outputPath !== undefined ? totalChars : retained.length;

      if (keepInline) {
        const pointer = renderAppendedPointer(
          outputPath,
          preservedChars,
          totalChars,
          footer,
          shaped.hasMedia,
          nextStep,
        );
        return { body: appendToBody(shaped.body, pointer), truncated: true };
      }
      const pointer = renderPersisted({
        call,
        preview: retained,
        outputPath,
        preservedChars,
        totalChars,
        maxChars,
        suffix: footer,
        hasMedia: shaped.hasMedia,
        nextStep,
      });
      return { body: mergePointer(shaped.body, pointer), truncated: true };
    },
  };
}

interface ShapedBody {
  readonly body: ToolResultBody;
  readonly textChars: number;
  readonly hasMedia: boolean;
}

async function preserveSafely(
  context: ToolResultLimitContext,
  read: () => Promise<string | undefined>,
): Promise<string | undefined> {
  try {
    const text = await read();
    return text === undefined ? undefined : await context.preserve(text);
  } catch {
    return undefined;
  }
}

function shapedText(text: string | undefined): ShapedBody {
  return { body: text ?? '', textChars: text?.length ?? Number.POSITIVE_INFINITY, hasMedia: false };
}

function shapeParts(body: readonly ContentPart[], maxLineChars: number): ShapedBody {
  const out: ContentPart[] = [];
  let textChars = 0;
  let hasMedia = false;
  for (const part of body) {
    if (part.type === 'text') {
      const text = shapeLines(part.text, maxLineChars);
      out.push({ type: 'text', text });
      textChars += text.length;
      continue;
    }
    if (part.type === 'think') {
      textChars += part.think.length + (part.encrypted?.length ?? 0);
    } else {
      hasMedia = true;
    }
    out.push(part);
  }
  return { body: out, textChars, hasMedia };
}

function bodyText(body: ToolResultBody): string {
  if (typeof body === 'string') return body;
  let text = '';
  for (const part of body) {
    if (part.type === 'text') text += part.text;
    else if (part.type === 'think') text += part.think;
  }
  return text;
}

function mergePointer(body: ToolResultBody, pointer: string): ToolResultBody {
  if (typeof body === 'string') return pointer;
  const mediaParts = body.filter((part) => part.type !== 'text' && part.type !== 'think');
  if (mediaParts.length === 0) return pointer;
  return [{ type: 'text', text: pointer }, ...mediaParts];
}

function appendToBody(body: ToolResultBody, text: string): ToolResultBody {
  if (typeof body === 'string') {
    return body.endsWith('\n') || body.length === 0 ? `${body}${text}` : `${body}\n${text}`;
  }
  const parts = [...body];
  const last = parts.at(-1);
  if (last !== undefined && last.type === 'text') {
    parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${text}` };
  } else {
    parts.push({ type: 'text', text });
  }
  return parts;
}

function renderAppendedPointer(
  outputPath: string,
  preservedChars: number,
  totalChars: number,
  suffix: string,
  hasMedia: boolean,
  nextStep: string | undefined,
): string {
  const firstLine =
    totalChars > preservedChars
      ? `[Per-line truncation occurred; only the first ${String(preservedChars)} characters (of ${String(totalChars)}) were saved to a file.`
      : hasMedia
        ? '[Per-line truncation occurred; the complete text output was saved to a file (media parts stay attached to this result).'
        : '[Per-line truncation occurred; the complete output was saved to a file.';
  const lines = [firstLine];
  if (nextStep === undefined) {
    lines.push(`output_path: ${outputPath}]`);
  } else {
    lines.push(`output_path: ${outputPath}`, `next_step: ${nextStep}]`);
  }
  if (suffix.length > 0) lines.push('', suffix);
  return lines.join('\n');
}

interface PersistedPointer {
  readonly call: Pick<ToolCall, 'id' | 'name'>;
  readonly preview: RetainedText;
  readonly outputPath: string;
  readonly preservedChars: number;
  readonly totalChars: number;
  readonly maxChars: number;
  readonly suffix: string;
  readonly hasMedia: boolean;
  readonly nextStep: string | undefined;
}

function renderPersisted(pointer: PersistedPointer): string {
  const { call, preview, outputPath, preservedChars, totalChars, maxChars, suffix, hasMedia, nextStep } = pointer;
  const partial = preservedChars < totalChars;
  const lines = [
    partial
      ? `Tool output exceeded ${String(maxChars)} characters; the first ${String(preservedChars)} characters (of ${String(totalChars)}) were saved to a file.`
      : hasMedia
        ? `Tool output exceeded ${String(maxChars)} characters; the full text output was saved to a file (media parts stay attached to this result).`
        : `Tool output exceeded ${String(maxChars)} characters; the full output was saved to a file.`,
    `tool_name: ${call.name}`,
    `tool_call_id: ${call.id}`,
    partial
      ? `output_size_chars: ${String(totalChars)} (only the first ${String(preservedChars)} characters were preserved)`
      : `output_size_chars: ${String(totalChars)}`,
  ];
  if (preservedChars === preview.length) {
    lines.push(`output_size_bytes: ${String(preview.bytes)}`);
  }
  lines.push(`output_path: ${outputPath}`);
  if (nextStep !== undefined) lines.push(`next_step: ${nextStep}`);
  appendPreviewLines(lines, preview);
  if (suffix.length > 0) lines.push('', suffix);
  return lines.join('\n');
}

function renderUnpersisted(
  call: Pick<ToolCall, 'id' | 'name'>,
  preview: RetainedText,
  totalChars: number,
  maxChars: number,
  suffix: string,
): string {
  const lines = [
    `Tool output exceeded ${String(maxChars)} characters and could not be saved to a file; only this preview is available.`,
    `tool_name: ${call.name}`,
    `tool_call_id: ${call.id}`,
    `output_size_chars: ${String(totalChars)}`,
  ];
  appendPreviewLines(lines, preview);
  if (suffix.length > 0) lines.push('', suffix);
  return lines.join('\n');
}

function appendPreviewLines(lines: string[], { length, head, tail, tailStart }: RetainedText): void {
  lines.push('', `[preview: chars [0, ${String(head.length)})]`, head);
  if (tail === '') return;
  if (tailStart > head.length) {
    lines.push('', `[elided: chars [${String(head.length)}, ${String(tailStart)})]`);
  }
  lines.push('', `[preview: chars [${String(tailStart)}, ${String(length)})]`, tail);
}

function dropInlineSuffixLines(suffix: string, shapedText: string): string {
  if (suffix.length === 0) return '';
  const lines = suffix.split('\n');
  if (!lines.some((line) => line.length > 0 && shapedText.includes(line))) return suffix;
  return lines
    .filter((line) => line.length > 0 && !shapedText.includes(line))
    .join('\n');
}
