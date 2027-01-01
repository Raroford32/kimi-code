export class RequestRefusedError extends Error {
  override readonly name = 'RequestRefusedError';
}

export function requestRefusalOf(error: unknown): RequestRefusedError | undefined {
  const seen = new Set<unknown>();
  for (let current = error; current instanceof Error && !seen.has(current); current = current.cause) {
    if (current instanceof RequestRefusedError) return current;
    seen.add(current);
  }
  return undefined;
}
