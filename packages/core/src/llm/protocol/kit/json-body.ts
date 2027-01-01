type JsonObject = Readonly<Record<string, unknown>>;

const SMALLEST_KEPT_LENGTH = 1024;
const LARGEST_KEPT_LENGTH = 1024 * 1024;
const JSON_CONTENT_TYPE = { 'content-type': 'application/json' };

const textEncoder = new TextEncoder();
const keptBytes = new WeakMap<object, Uint8Array>();

class BodyPieces {
  private readonly pieces: Uint8Array[] = [];
  private pendingText = '';

  text(text: string): void {
    this.pendingText += text;
  }

  bytes(bytes: Uint8Array): void {
    this.encodePendingText();
    this.pieces.push(bytes);
  }

  joined(): Uint8Array<ArrayBuffer> {
    this.encodePendingText();
    return Buffer.concat(this.pieces);
  }

  private encodePendingText(): void {
    if (this.pendingText === '') return;
    this.pieces.push(textEncoder.encode(this.pendingText));
    this.pendingText = '';
  }
}

function isJsonObject(value: unknown): value is JsonObject {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { readonly toJSON?: unknown }).toJSON !== 'function'
  );
}

function isObjectList(value: unknown): value is readonly JsonObject[] {
  return Array.isArray(value) && value.length > 0 && value.every(isJsonObject);
}

function writeObject(pieces: BodyPieces, object: JsonObject): void {
  let separator = '{';
  for (const [key, value] of Object.entries(object)) {
    if (isObjectList(value)) {
      pieces.text(`${separator}${JSON.stringify(key)}:`);
      writeList(pieces, value);
    } else {
      const json = JSON.stringify(value);
      if (json === undefined) continue;
      pieces.text(`${separator}${JSON.stringify(key)}:${json}`);
    }
    separator = ',';
  }
  pieces.text(separator === '{' ? '{}' : '}');
}

function writeList(pieces: BodyPieces, list: readonly JsonObject[]): void {
  let separator = '[';
  for (const entry of list) {
    pieces.text(separator);
    writeEntry(pieces, entry);
    separator = ',';
  }
  pieces.text(']');
}

function writeEntry(pieces: BodyPieces, entry: JsonObject): void {
  const kept = keptBytes.get(entry);
  if (kept !== undefined) {
    pieces.bytes(kept);
  } else if (isObjectList(entry['content'])) {
    writeObject(pieces, entry);
  } else {
    writeLeaf(pieces, entry);
  }
}

function writeLeaf(pieces: BodyPieces, entry: JsonObject): void {
  const json = JSON.stringify(entry);
  if (json.length < SMALLEST_KEPT_LENGTH || json.length > LARGEST_KEPT_LENGTH) {
    pieces.text(json);
    return;
  }
  const bytes = textEncoder.encode(json);
  keptBytes.set(entry, bytes);
  pieces.bytes(bytes);
}

export function encodeJsonBody(body: object): Uint8Array<ArrayBuffer> {
  const pieces = new BodyPieces();
  writeObject(pieces, body as JsonObject);
  return pieces.joined();
}

interface RequestOptions {
  readonly signal: AbortSignal;
  readonly headers?: Readonly<Record<string, string>>;
}

export function withJsonBody(body: object, { signal, headers }: RequestOptions) {
  return { signal, headers: { ...JSON_CONTENT_TYPE, ...headers }, body: encodeJsonBody(body) };
}
