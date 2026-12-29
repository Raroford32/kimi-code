import type { ToolCallItem } from '../../protocol/conversation';

export type LiveOutput = Pick<ToolCallItem, 'output' | 'output_omitted_bytes'>;

export type LiveOutputChange =
  | { readonly kind: 'added'; readonly text: string }
  | { readonly kind: 'replaced' };

interface OutputWindow {
  text: string;
  bytes: number;
  end: number;
  loadedTo?: number;
}

export class LiveOutputs {
  private readonly windows = new Map<string, OutputWindow>();
  private bytes = 0;

  constructor(private readonly budgetBytes: number) {}

  append(toolCallId: string, offset: number, text: string): LiveOutputChange | undefined {
    if (text.length === 0) return undefined;
    const size = Buffer.byteLength(text);
    const window = this.windows.get(toolCallId);
    const end = window?.end ?? 0;
    if (window === undefined || offset > end) {
      this.put(toolCallId, { text, bytes: size, end: offset + size });
      return offset === end ? { kind: 'added', text } : { kind: 'replaced' };
    }
    const overlap = end - offset;
    if (overlap > 0 && (window.loadedTo !== end || size <= overlap)) return undefined;
    const added = overlap === 0 ? text : Buffer.from(text).toString('utf8', overlap);
    this.put(toolCallId, { text: window.text + added, bytes: window.bytes + size - overlap, end: offset + size });
    return { kind: 'added', text: added };
  }

  load(toolCallId: string, offset: number, data: Uint8Array): void {
    const whole = wholeCharacters(data);
    const start = offset + whole.start;
    const end = start + whole.bytes.byteLength;
    const window = this.windows.get(toolCallId);
    const seen = window === undefined ? end : window.end - window.bytes;
    if (seen > end || seen < start) return;
    const older = whole.bytes.toString('utf8', 0, seen - start);
    this.put(toolCallId, {
      text: older + (window?.text ?? ''),
      bytes: seen - start + (window?.bytes ?? 0),
      end: window?.end ?? end,
      loadedTo: window === undefined ? end : undefined,
    });
  }

  read(toolCallId: string): LiveOutput | undefined {
    const window = this.windows.get(toolCallId);
    if (window === undefined) return undefined;
    const omitted = window.end - window.bytes;
    return { output: window.text, output_omitted_bytes: omitted === 0 ? undefined : omitted };
  }

  delete(toolCallId: string): void {
    this.bytes -= this.windows.get(toolCallId)?.bytes ?? 0;
    this.windows.delete(toolCallId);
  }

  clear(): void {
    this.windows.clear();
    this.bytes = 0;
  }

  fit(): void {
    if (this.bytes <= this.budgetBytes) return;
    let left = this.budgetBytes;
    let waiting = this.windows.size;
    for (const window of [...this.windows.values()].toSorted((a, b) => a.bytes - b.bytes)) {
      const share = Math.floor(left / waiting);
      if (window.bytes > share) keepNewest(window, share);
      left -= window.bytes;
      waiting -= 1;
    }
    this.bytes = this.budgetBytes - left;
  }

  private put(toolCallId: string, window: OutputWindow): void {
    this.bytes += window.bytes - (this.windows.get(toolCallId)?.bytes ?? 0);
    this.windows.set(toolCallId, window);
    if (this.bytes > this.budgetBytes * 2) this.fit();
  }
}

export function newestBytes(text: string, limit: number): Buffer {
  const bytes = Buffer.from(text);
  return bytes.subarray(characterStart(bytes, Math.max(0, bytes.byteLength - limit)));
}

function keepNewest(window: OutputWindow, limit: number): void {
  const bytes = newestBytes(window.text, limit);
  window.text = bytes.toString('utf8');
  window.bytes = bytes.byteLength;
}

function wholeCharacters(data: Uint8Array): { readonly start: number; readonly bytes: Buffer } {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const start = characterStart(bytes, 0);
  let lead = bytes.byteLength - 1;
  while (lead > start && isContinuation(bytes[lead]!)) lead -= 1;
  const complete = lead < start || lead + characterBytes(bytes[lead]!) <= bytes.byteLength;
  return { start, bytes: bytes.subarray(start, complete ? bytes.byteLength : lead) };
}

function characterStart(bytes: Buffer, from: number): number {
  let start = from;
  while (start < bytes.byteLength && isContinuation(bytes[start]!)) start += 1;
  return start;
}

function characterBytes(lead: number): number {
  if (lead >= 0xf0) return 4;
  if (lead >= 0xe0) return 3;
  return lead >= 0xc0 ? 2 : 1;
}

function isContinuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}
