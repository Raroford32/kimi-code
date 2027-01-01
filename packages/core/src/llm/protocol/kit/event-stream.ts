import { isAbortError } from '#/llm/protocol/errors';

export interface ServerSentEvent {
  readonly event: string | undefined;
  readonly data: string;
}

class EventParser {
  private rest = '';
  private event: string | undefined;
  private data: string[] = [];

  push(chunk: string): ServerSentEvent[] {
    let text = this.rest + chunk;
    let heldBack = '';
    if (text.includes('\r')) {
      if (text.endsWith('\r')) heldBack = '\r';
      text = text.slice(0, text.length - heldBack.length).replaceAll(/\r\n?/g, '\n');
    }
    const events: ServerSentEvent[] = [];
    let start = 0;
    for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
      const event = this.line(text.slice(start, end));
      if (event !== undefined) events.push(event);
      start = end + 1;
    }
    this.rest = text.slice(start) + heldBack;
    return events;
  }

  end(): ServerSentEvent[] {
    return this.rest.endsWith('\r') ? this.push('\n') : [];
  }

  private line(line: string): ServerSentEvent | undefined {
    if (line === '') return this.dispatch();
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(line[colon + 1] === ' ' ? colon + 2 : colon + 1);
    if (field === 'data') this.data.push(value);
    else if (field === 'event') this.event = value;
    return undefined;
  }

  private dispatch(): ServerSentEvent | undefined {
    const { event, data } = this;
    this.event = undefined;
    this.data = [];
    return data.length === 0 && (event === undefined || event === '') ? undefined : { event, data: data.join('\n') };
  }
}

const ENDED = { done: true, value: undefined } as const;

class EventStreamIterator<TChunk> implements AsyncIterator<TChunk, undefined> {
  private readonly parser = new EventParser();
  private readonly decoder = new TextDecoder();
  private events: readonly ServerSentEvent[] = [];
  private position = 0;

  constructor(
    private readonly reader: ReadableStreamDefaultReader<Uint8Array>,
    private readonly chunkOf: (event: ServerSentEvent) => TChunk | undefined,
  ) {}

  next(): Promise<IteratorResult<TChunk, undefined>> {
    try {
      const chunk = this.nextArrived();
      return chunk === undefined ? this.read() : Promise.resolve({ done: false, value: chunk });
    } catch (error) {
      return this.failWith(error);
    }
  }

  async return(): Promise<IteratorResult<TChunk, undefined>> {
    await this.reader.cancel().catch(() => undefined);
    return ENDED;
  }

  private nextArrived(): TChunk | undefined {
    while (this.position < this.events.length) {
      const chunk = this.chunkOf(this.events[this.position++]!);
      if (chunk !== undefined) return chunk;
    }
    return undefined;
  }

  private async read(): Promise<IteratorResult<TChunk, undefined>> {
    try {
      for (;;) {
        const { done, value } = await this.reader.read();
        this.events = done ? this.parser.end() : this.parser.push(this.decoder.decode(value, { stream: true }));
        this.position = 0;
        const chunk = this.nextArrived();
        if (chunk !== undefined) return { done: false, value: chunk };
        if (done) return ENDED;
      }
    } catch (error) {
      if (isAbortError(error)) return ENDED;
      return this.failWith(error);
    }
  }

  private async failWith(reason: unknown): Promise<never> {
    await this.reader.cancel().catch(() => undefined);
    throw reason;
  }
}

export function readEventStream<TChunk>(
  body: ReadableStream<Uint8Array>,
  chunkOf: (event: ServerSentEvent) => TChunk | undefined,
): AsyncIterable<TChunk> {
  return { [Symbol.asyncIterator]: () => new EventStreamIterator(body.getReader(), chunkOf) };
}
