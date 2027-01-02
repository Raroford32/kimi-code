import type { ToolDescription } from '#/llm/message';
import { sha256Hex } from '#/utils/hash';
import { memoizeByIdentity, memoizeRecent } from '#/utils/memo';

const KEPT_HASHES = 32;

const toolSignature = memoizeByIdentity(({ name, description, parameters }: ToolDescription) =>
  JSON.stringify({ name, description, parameters }),
);

export const hashOfText = memoizeRecent(KEPT_HASHES, (text) => sha256Hex(new TextEncoder().encode(text)));

export function hashOfTools(tools: readonly ToolDescription[]): string {
  return hashOfText(`[${tools.map(toolSignature).join(',')}]`);
}
