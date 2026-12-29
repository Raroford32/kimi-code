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

export function clipSwarmResult(
  members: readonly SwarmMemberResult[],
  maxChars: number,
  outputPath: string | undefined,
): string {
  const head = headLines(members);
  let nextLine = head.length + 1;
  const rows = members.map((member): ClippedRow => {
    const report = reportOf(member);
    const firstLine = nextLine;
    nextLine += renderRow(member, report).split('\n').length;
    return {
      member: { ...member, item: member.item === undefined ? undefined : cut(member.item, MAX_ITEM_LABEL_CHARS) },
      report,
      cutAttributes: ` truncated="true"${outputPath === undefined ? '' : ` lines="${String(firstLine)}-${String(nextLine - 1)}"`}`,
    };
  });
  const frame = [...head, fullReportsNote(outputPath), ...rows.map(({ member }) => renderRow(member, '')), RESULT_END];
  const share = fairShare(rows.map(({ report }) => report.length), maxChars - frame.join('\n').length);
  return [
    ...head,
    fullReportsNote(outputPath),
    ...rows.map(({ member, report, cutAttributes }) =>
      report.length <= share
        ? renderRow(member, report)
        : renderRow(member, cut(report, share - cutAttributes.length - CUT_MARK.length), cutAttributes)),
    RESULT_END,
  ].join('\n');
}

function headLines(members: readonly SwarmMemberResult[]): string[] {
  const unfinished =
    members.some((member) => member.status !== 'completed' || member.stopReason !== undefined) &&
    members.some((member) => member.agentId !== undefined);
  return [
    '<agent_swarm_result>',
    `<summary>${summaryOf(members)}</summary>`,
    ...(unfinished ? [RESUME_HINT] : []),
  ];
}

function summaryOf(members: readonly SwarmMemberResult[]): string {
  return (['completed', 'failed', 'aborted'] as const).flatMap((status) => {
    const count = members.filter((member) => member.status === status).length;
    return count > 0 ? [`${status}: ${String(count)}`] : [];
  }).join(', ');
}

function renderRow(member: SwarmMemberResult, report: string, cutAttributes = ''): string {
  const mode = member.mode === undefined ? '' : ` mode="${member.mode}"`;
  const agentId = member.agentId === undefined ? '' : ` agent_id="${member.agentId}"`;
  const item = member.item === undefined ? '' : ` item="${escapeXmlAttribute(member.item)}"`;
  const state = member.state === undefined ? '' : ` state="${member.state}"`;
  const stopReason =
    member.stopReason === undefined ? '' : ` stop_reason="${escapeXmlAttribute(member.stopReason)}"`;
  return `<subagent${mode}${agentId}${item}${state} outcome="${member.status}"${stopReason}${cutAttributes}>${report}</subagent>`;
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
