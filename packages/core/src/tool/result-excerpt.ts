import { codePointBoundaryStart, sliceOnCodePointBoundary } from '#/utils/code-points';

const TRUNCATION_MARKER = '[...truncated]';
const LINE = /[^\r\n]*(?:\r\n|[\n\r])|[^\r\n]+/g;
const LINE_BREAK = /[\r\n]+$/;
const PREVIEW_HEAD_CHARS = 4_096;
const PREVIEW_TAIL_CHARS = 1_024;

export interface ResultTextLimits {
  readonly maxChars: number;
  readonly maxLineChars: number;
  readonly maxRetainedChars: number;
}

export interface RetainedText {
  readonly length: number;
  readonly bytes: number;
  readonly head: string;
  readonly tail: string;
  readonly tailStart: number;
}

export interface MeasuredText {
  readonly shaped: string | undefined;
  readonly retained: RetainedText;
}

export class ResultExcerpt {
  private written = 0;
  private carry = '';
  private head = '';
  private shaped: string | undefined = '';
  private line = '';
  private retainedChars = 0;
  private retainedBytes = 0;
  private retainedEnd = '';
  private saturated = false;

  constructor(private readonly limits: ResultTextLimits) {}

  static of(text: string, limits: ResultTextLimits): ResultExcerpt {
    const excerpt = new ResultExcerpt(limits);
    excerpt.write(text);
    return excerpt;
  }

  get length(): number {
    return this.written;
  }

  get body(): string {
    const { maxChars } = this.limits;
    if (this.written <= maxChars) return this.head + this.carry;
    const head = (this.head + this.carry).slice(0, maxChars + 1);
    const { tail } = this.measure().retained;
    const rest = this.written - head.length;
    if (rest <= tail.length) return head + tail.slice(tail.length - rest);
    return `${head}\n[...${String(rest - tail.length)} characters left out...]\n${tail}`;
  }

  write(text: string): void {
    this.written += text.length;
    const joined = this.carry + text;
    const end = endsInsideUnit(joined) ? joined.length - 1 : joined.length;
    this.carry = joined.slice(end);
    this.take(joined.slice(0, end));
  }

  followedBy(text: string): ResultExcerpt {
    const copy = this.copy();
    copy.write(text);
    return copy;
  }

  measure(): MeasuredText {
    if (this.carry !== '') {
      const settled = this.copy();
      settled.carry = '';
      settled.take(this.carry);
      return settled.measure();
    }
    const shaped = this.shaped === undefined ? undefined : this.shaped + shapeLine(this.line, this.limits.maxLineChars);
    const head = sliceOnCodePointBoundary(this.head.slice(0, this.retainedChars), PREVIEW_HEAD_CHARS);
    const endStart = this.retainedChars - this.retainedEnd.length;
    const from = codePointBoundaryStart(this.retainedEnd, Math.max(head.length, this.retainedChars - PREVIEW_TAIL_CHARS) - endStart);
    return {
      shaped: shaped !== undefined && shaped.length <= this.limits.maxChars ? shaped : undefined,
      retained: { length: this.retainedChars, bytes: this.retainedBytes, head, tail: this.retainedEnd.slice(from), tailStart: endStart + from },
    };
  }

  private copy(): ResultExcerpt {
    return Object.assign(new ResultExcerpt(this.limits), this);
  }

  private take(text: string): void {
    if (text.length === 0) return;
    const room = Math.max(this.limits.maxChars, PREVIEW_HEAD_CHARS) + 1 - this.head.length;
    if (room > 0) this.head += room < text.length ? detached(text.slice(0, room)) : text;
    this.shape(text);
    this.retain(text);
  }

  private shape(text: string): void {
    if (this.shaped === undefined) return;
    const { maxChars, maxLineChars } = this.limits;
    for (const [piece] of text.matchAll(LINE)) {
      const lineBreak = LINE_BREAK.exec(piece)?.[0] ?? '';
      const room = maxLineChars + 1 - this.line.length;
      this.line += detached(piece.slice(0, Math.min(room, piece.length - lineBreak.length)));
      if (lineBreak === '') return;
      this.shaped += shapeLine(this.line + lineBreak, maxLineChars);
      this.line = '';
      if (this.shaped.length <= maxChars) continue;
      this.shaped = undefined;
      return;
    }
  }

  private retain(text: string): void {
    if (this.saturated) return;
    const kept = sliceOnCodePointBoundary(text, this.limits.maxRetainedChars - this.retainedChars);
    this.saturated = kept.length !== text.length;
    if (kept.length === 0) return;
    this.retainedChars += kept.length;
    this.retainedBytes += Buffer.byteLength(kept);
    const joined = kept.length > PREVIEW_TAIL_CHARS ? kept : this.retainedEnd + kept;
    this.retainedEnd = detached(joined.slice(-PREVIEW_TAIL_CHARS - 1));
  }
}

export function shapeLine(line: string, maxLineChars: number): string {
  if (line.length <= maxLineChars) return line;
  const suffix = TRUNCATION_MARKER + (LINE_BREAK.exec(line)?.[0] ?? '');
  return sliceOnCodePointBoundary(line, Math.max(maxLineChars, suffix.length) - suffix.length) + suffix;
}

export function shapeLines(text: string, maxLineChars: number): string {
  return (text.match(LINE) ?? []).map((line) => shapeLine(line, maxLineChars)).join('');
}

function endsInsideUnit(text: string): boolean {
  const last = text.charCodeAt(text.length - 1);
  return last === 0x0d || (last >= 0xd800 && last <= 0xdbff);
}

function detached(part: string): string {
  return ` ${part}`.slice(1);
}
