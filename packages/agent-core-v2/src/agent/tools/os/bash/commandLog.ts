import { open } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

import { ToolOutputAccumulator } from '#/tool/output-accumulator';
import { DEFAULT_TOOL_RESULT_MAX_RETAINED_CHARS } from '#/tool/toolContract';

const READ_BYTES = 256 * 1024;

export async function readLogText(path: string, chars: number): Promise<string> {
  const pieces: string[] = [];
  let left = chars;
  await readLog(path, Number.MAX_SAFE_INTEGER, (text) => {
    pieces.push(text.slice(0, left));
    left -= text.length;
    return left > 0;
  });
  return pieces.join('');
}

export async function readFinishedLog(path: string): Promise<{ readonly builder: ToolOutputAccumulator; readonly sizeBytes: number }> {
  const log = { read: (chars: number) => readLogText(path, chars) };
  const builder = new ToolOutputAccumulator(log);
  try {
    const sizeBytes = await readLog(path, DEFAULT_TOOL_RESULT_MAX_RETAINED_CHARS, (text) => {
      builder.write(text);
      return true;
    });
    return { builder, sizeBytes };
  } catch {
    return { builder: new ToolOutputAccumulator(log), sizeBytes: 0 };
  }
}

async function readLog(path: string, maxBytes: number, onText: (text: string) => boolean): Promise<number> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const end = Math.min(size, maxBytes);
    const buffer = Buffer.allocUnsafe(Math.min(end, READ_BYTES));
    const decoder = new StringDecoder('utf8');
    for (let offset = 0; offset < end;) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.byteLength, end - offset), offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
      if (!onText(decoder.write(buffer.subarray(0, bytesRead)))) return size;
    }
    onText(decoder.end());
    return size;
  } finally {
    await file.close();
  }
}
