import { firstDelimitedText, textAttributes } from './textElements';

export interface SwarmResultSubagent {
  /** Its place in the swarm. Only in a result that does not list all of them. */
  index?: number;
  outcome: string;
  item?: string;
  agentId?: string;
  mode?: string;
  state?: string;
  body: string;
}

export interface SwarmResult {
  summary: string;
  completed: number;
  failed: number;
  aborted: number;
  total: number;
  subagents: SwarmResultSubagent[];
  rowsAfterGap?: number;
  resumeHint?: string;
}

const SUBAGENT_OPEN = '<subagent';
const SUBAGENT_CLOSE = '</subagent>';
const RESULT_CLOSE = '</agent_swarm_result>';
const COUNT_RE = /(completed|failed|aborted):\s*(\d+)/g;
const OVERSIZE_NOTICE = 'Tool output exceeded ';
const GAP_MARKER = '\n\n[elided: chars [';
const PREVIEW_MARKER = '\n\n[preview: chars [';
const CUT_LINE_END = '[...truncated]\n';

function unescapeAttr(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const [name, value] of Object.entries(textAttributes(raw, /[a-z_]/))) {
    attrs[name] = unescapeAttr(value);
  }
  return attrs;
}

function parseCounts(summary: string): Pick<SwarmResult, 'completed' | 'failed' | 'aborted'> {
  const counts = { completed: 0, failed: 0, aborted: 0 };
  COUNT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = COUNT_RE.exec(summary)) !== null) {
    const key = m[1] as 'completed' | 'failed' | 'aborted';
    counts[key] = Number(m[2]);
  }
  return counts;
}

type RowFrame = { attrs: string; bodyStart: number };

function parseSubagent(attrs: string, body: string): SwarmResultSubagent {
  const parsed = parseAttrs(attrs);
  return {
    ...(parsed['index'] === undefined ? {} : { index: Number(parsed['index']) }),
    outcome: parsed['outcome'] ?? 'completed',
    item: parsed['item'],
    agentId: parsed['agent_id'],
    mode: parsed['mode'],
    state: parsed['state'],
    body: body.trim().replaceAll(/&lt;(?=\/?subagent\b)/g, '<'),
  };
}

type ChunkKind = 'whole' | 'beforeGap' | 'afterGap';

function parseSubagents(text: string, chunk: ChunkKind): SwarmResultSubagent[] {
  const subs: SwarmResultSubagent[] = [];
  const stack: (RowFrame | null)[] = [];
  const closeRow = (end: number): void => {
    const row = stack[0];
    if (row) subs.push(parseSubagent(row.attrs, text.slice(row.bodyStart, end)));
    stack.length = 0;
  };
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf('<', cursor);
    if (start === -1) break;
    cursor = start + 1;
    const opens = text.startsWith(SUBAGENT_OPEN, start) && !/\w/.test(text[start + SUBAGENT_OPEN.length] ?? '');
    if (stack.length > 0 && (opens || text.startsWith(RESULT_CLOSE, start)) && text.endsWith(CUT_LINE_END, start)) closeRow(start);
    if (text.startsWith(SUBAGENT_CLOSE, start)) {
      cursor = start + SUBAGENT_CLOSE.length;
      if (stack.length === 1) closeRow(start);
      else stack.pop();
    } else if (opens && (chunk !== 'afterGap' || stack.length > 0 || start === 0 || text[start - 1] === '\n')) {
      const attrsStart = start + SUBAGENT_OPEN.length;
      const end = text.indexOf('>', attrsStart);
      if (end === -1) break;
      cursor = end + 1;
      stack.push(stack.length === 0 ? { attrs: text.slice(attrsStart, end), bodyStart: cursor } : null);
    }
  }
  if (chunk === 'beforeGap') closeRow(text.length);
  return subs;
}

function splitAtGap(text: string): [head: string, tail: string | undefined] {
  const gap = text.startsWith(OVERSIZE_NOTICE) ? text.indexOf(GAP_MARKER) : -1;
  if (gap === -1) return [text, undefined];
  const preview = text.indexOf(PREVIEW_MARKER, gap + GAP_MARKER.length);
  const tailStart = preview === -1 ? -1 : text.indexOf('\n', preview + PREVIEW_MARKER.length);
  return [text.slice(0, gap), tailStart === -1 ? '' : text.slice(tailStart + 1)];
}

export function isSwarmRejection(output: string[] | string | undefined | null): boolean {
  const text = Array.isArray(output) ? output.join('\n') : (output ?? '');
  return parseSwarmResult(text) === null && !/\b(?:aborted|cancelled|interrupted)\b/i.test(text);
}

export function parseSwarmResult(output: string[] | string | undefined | null): SwarmResult | null {
  if (output === undefined || output === null) return null;
  const text = Array.isArray(output) ? output.join('\n') : output;
  if (!text.includes('<agent_swarm_result>')) return null;

  const summary = firstDelimitedText(text, '<summary>', '</summary>')?.trim() ?? '';
  const { completed, failed, aborted } = parseCounts(summary);
  const resumeHint = firstDelimitedText(text, '<resume_hint>', '</resume_hint>')?.trim();
  const [head, tail] = splitAtGap(text);
  const listed = parseSubagents(head, tail === undefined ? 'whole' : 'beforeGap');
  const afterGap = tail === undefined ? undefined : parseSubagents(tail, 'afterGap');
  const subagents = afterGap === undefined ? listed : [...listed, ...afterGap];

  const totalFromSummary = completed + failed + aborted;
  return {
    summary,
    completed,
    failed,
    aborted,
    total: totalFromSummary > 0 ? totalFromSummary : subagents.length,
    subagents,
    rowsAfterGap: afterGap?.length,
    resumeHint,
  };
}
