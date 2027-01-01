import { sliceOnCodePointBoundary } from '@moonshot-ai/core/utils/code-points';

export interface SwarmMemberResult {
  readonly mode?: 'resume';
  readonly item?: string;
  readonly agentId?: string;
  readonly status: 'completed' | 'failed' | 'aborted';
  readonly state?: 'started' | 'not_started';
  readonly result?: string;
  readonly stopReason?: string;
  readonly error?: string;
}

interface ClippedRow {
  readonly member: SwarmMemberResult;
  /** Its place in the swarm, which the order of the rows tells only while all of them are listed. */
  readonly index: number;
  readonly report: string;
  readonly cutAttributes: string;
}

const MAX_ITEM_LABEL_CHARS = 200;
const CUT_MARK = '…';
const RESULT_END = '</agent_swarm_result>';
const RESUME_HINT =
  '<resume_hint>Call AgentSwarm with resume_agent_ids using the agent_id values in this result to continue unfinished work.</resume_hint>';

export function renderSwarmResult(members: readonly SwarmMemberResult[]): string {
  return [...headLines(members), ...members.map((member) => renderRow(member, reportOf(member))), RESULT_END].join('\n');
}

/**
 * Shortens the long reports until the result has `maxChars`. Every subagent keeps its row, unless the rows alone take more
 * than `maxRowChars`. Then those that did not finish go first, because the agent may want to go on with them.
 */
export function clipSwarmResult(
  members: readonly SwarmMemberResult[],
  maxChars: number,
  outputPath: string | undefined,
  maxRowChars = Number.POSITIVE_INFINITY,
): string {
  const head = headLines(members);
  let nextLine = head.length + 1;
  const all = members.map((member, position): ClippedRow => {
    const report = reportOf(member);
    const firstLine = nextLine;
    nextLine += renderRow(member, report).split('\n').length;
    return {
      member: { ...member, item: member.item === undefined ? undefined : cut(member.item, MAX_ITEM_LABEL_CHARS) },
      index: position + 1,
      report,
      cutAttributes: ` truncated="true"${outputPath === undefined ? '' : ` lines="${String(firstLine)}-${String(nextLine - 1)}"`}`,
    };
  });
  const listed = rowsWithin(all, maxRowChars);
  const notes = [fullReportsNote(outputPath), ...(listed === all ? [] : [unlistedNote(all, listed, outputPath)])];
  const render = ({ member, index }: ClippedRow, report: string, cutAttributes?: string): string =>
    renderRow(member, report, cutAttributes, listed === all ? undefined : index);
  const frame = [...head, ...notes, ...listed.map((row) => render(row, '')), RESULT_END];
  const share = fairShare(listed.map(({ report }) => report.length), maxChars - frame.join('\n').length);
  return [
    ...head,
    ...notes,
    ...listed.map((row) =>
      row.report.length <= share
        ? render(row, row.report)
        : render(row, cut(row.report, share - row.cutAttributes.length - CUT_MARK.length), row.cutAttributes)),
    RESULT_END,
  ].join('\n');
}

function rowsWithin(rows: readonly ClippedRow[], maxChars: number): readonly ClippedRow[] {
  const listed = new Set<ClippedRow>();
  let left = maxChars;
  for (const row of [...rows.filter(({ member }) => isUnfinished(member)), ...rows.filter(({ member }) => !isUnfinished(member))]) {
    left -= renderRow(row.member, CUT_MARK, row.cutAttributes, row.index).length + 1;
    if (left < 0) break;
    listed.add(row);
  }
  return listed.size === rows.length ? rows : rows.filter((row) => listed.has(row));
}

function unlistedNote(all: readonly ClippedRow[], listed: readonly ClippedRow[], outputPath: string | undefined): string {
  const isListed = new Set(listed);
  const unlisted = all.filter((row) => !isListed.has(row)).map(({ member }) => member);
  const where = outputPath === undefined ? '' : ' They are in output_path, in the order of the subagents. To find one there, use Grep with its item.';
  return `<unlisted_subagents>${summaryOf(unlisted)}. Their rows did not fit into this result.${where}</unlisted_subagents>`;
}

function headLines(members: readonly SwarmMemberResult[]): string[] {
  const unfinished = members.some(isUnfinished) && members.some((member) => member.agentId !== undefined);
  return [
    '<agent_swarm_result>',
    `<summary>${summaryOf(members)}</summary>`,
    ...(unfinished ? [RESUME_HINT] : []),
  ];
}

function isUnfinished({ status, stopReason }: SwarmMemberResult): boolean {
  return status !== 'completed' || stopReason !== undefined;
}

function summaryOf(members: readonly SwarmMemberResult[]): string {
  return (['completed', 'failed', 'aborted'] as const).flatMap((status) => {
    const count = members.filter((member) => member.status === status).length;
    return count > 0 ? [`${status}: ${String(count)}`] : [];
  }).join(', ');
}

function renderRow(member: SwarmMemberResult, report: string, cutAttributes = '', index?: number): string {
  const place = index === undefined ? '' : ` index="${String(index)}"`;
  const mode = member.mode === undefined ? '' : ` mode="${member.mode}"`;
  const agentId = member.agentId === undefined ? '' : ` agent_id="${member.agentId}"`;
  const item = member.item === undefined ? '' : ` item="${escapeXmlAttribute(member.item)}"`;
  const state = member.state === undefined ? '' : ` state="${member.state}"`;
  const stopReason =
    member.stopReason === undefined ? '' : ` stop_reason="${escapeXmlAttribute(member.stopReason)}"`;
  return `<subagent${place}${mode}${agentId}${item}${state} outcome="${member.status}"${stopReason}${cutAttributes}>${report}</subagent>`;
}

function reportOf(member: SwarmMemberResult): string {
  const report = member.status === 'completed' ? (member.result ?? '') : (member.error ?? 'unknown error');
  return report.replaceAll(/<(?=\/?subagent\b)/g, '&lt;');
}

function fairShare(lengths: readonly number[], available: number): number {
  let left = Math.max(0, available);
  for (const [index, length] of lengths.toSorted((a, b) => a - b).entries()) {
    const share = Math.floor(left / (lengths.length - index));
    if (length > share) return share;
    left -= length;
  }
  return Number.POSITIVE_INFINITY;
}

function cut(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${sliceOnCodePointBoundary(text, Math.max(0, maxChars))}${CUT_MARK}`;
}

function fullReportsNote(outputPath: string | undefined): string {
  if (outputPath === undefined) {
    return '<full_reports>The full reports could not be saved to a file. Rows marked truncated="true" show only the start of a report.</full_reports>';
  }
  return [
    '<full_reports>',
    `output_path: ${outputPath}`,
    'next_step: Rows marked truncated="true" show only the start of a report. To read the rest, call Read with output_path, and take line_offset and n_lines from the lines="first-last" of that row. To search all reports, use Grep with output_path.',
    '</full_reports>',
  ].join('\n');
}

function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}
