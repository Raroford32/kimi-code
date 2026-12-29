import { describe, expect, it } from 'vitest';
import { parseSwarmResult } from '../../src/renderer/core/lib';

const TOOL_RESULT_MAX_CHARS = 50_000;
const PREVIEW_HEAD_CHARS = 4_096;
const PREVIEW_TAIL_CHARS = 1_024;
const MAX_LINE_CHARS = 2_000;

function swarmText(bodies: readonly string[]): string {
  return [
    '<agent_swarm_result>',
    `<summary>completed: ${bodies.length}</summary>`,
    ...bodies.map((body, i) => `<subagent agent_id="agent-${i}" item="item ${i + 1}" outcome="completed">${body}</subagent>`),
    '</agent_swarm_result>',
  ].join('\n');
}

function savedByOlderVersion(text: string): string {
  if (text.length <= TOOL_RESULT_MAX_CHARS) return text;
  const lines = text.split('\n').map((line) => (line.length <= MAX_LINE_CHARS ? line : `${line.slice(0, MAX_LINE_CHARS - 14)}[...truncated]`)).join('\n');
  if (lines.length <= TOOL_RESULT_MAX_CHARS) {
    return `${lines}\n[Per-line truncation occurred; the complete output was saved to a file.\noutput_path: /home/example/output.log]`;
  }
  const tailStart = text.length - PREVIEW_TAIL_CHARS;
  return [
    'Tool output exceeded 50000 characters; the full output was saved to a file.',
    'tool_name: AgentSwarm',
    'output_path: /home/example/output.log',
    '',
    `[preview: chars [0, ${PREVIEW_HEAD_CHARS})]`,
    text.slice(0, PREVIEW_HEAD_CHARS),
    '',
    `[elided: chars [${PREVIEW_HEAD_CHARS}, ${tailStart})]`,
    '',
    `[preview: chars [${tailStart}, ${text.length})]`,
    text.slice(tailStart),
  ].join('\n');
}

describe('parseSwarmResult for sessions saved by older versions', () => {
  it('lists the members on both sides of the cut and keeps their bodies apart', () => {
    const bodies = Array.from({ length: 127 }, (_, i) => `Report ${i}. ${'The exports are used. '.repeat(35)}`);
    const result = parseSwarmResult(savedByOlderVersion(swarmText(bodies)))!;
    expect(result.total).toBe(127);
    const cutRow = result.subagents.length - result.rowsAfterGap! - 1;
    expect(result.subagents.map((s) => s.agentId)).toEqual([...Array.from({ length: cutRow + 1 }, (_, i) => `agent-${i}`), 'agent-126']);
    expect(result.rowsAfterGap).toBe(1);
    expect(bodies[cutRow]!.startsWith(result.subagents[cutRow]!.body)).toBe(true);
    expect(result.subagents.at(-1)?.body).toBe(bodies[126]!.trim());
  });

  it('skips a member whose tag was cut in the middle', () => {
    const lead = swarmText([]).indexOf('</agent_swarm_result>');
    const first = `<subagent agent_id="agent-0" item="item 1" outcome="completed"></subagent>\n`;
    const fill = PREVIEW_HEAD_CHARS - lead - first.length - '<subagent agent_id="agent-1" it'.length;
    const result = parseSwarmResult(savedByOlderVersion(swarmText(['a'.repeat(fill), ...Array.from({ length: 60 }, () => 'b'.repeat(900))])))!;
    expect(result.subagents[0]).toMatchObject({ agentId: 'agent-0', outcome: 'completed' });
    expect(result.subagents.map((s) => s.agentId)).not.toContain('agent-1');
    expect(result.subagents.at(-1)?.agentId).toBe('agent-60');
  });

  it('lists every member when long lines lost their closing tags', () => {
    const result = parseSwarmResult(savedByOlderVersion(swarmText(Array.from({ length: 20 }, (_, i) => `${i} ${'x'.repeat(3_000)}`))))!;
    expect(result.subagents.map((s) => [s.agentId, s.item, s.outcome])).toEqual(
      Array.from({ length: 20 }, (_, i) => [`agent-${i}`, `item ${i + 1}`, 'completed']),
    );
    expect(result.rowsAfterGap).toBeUndefined();
  });

  it('does not mistake a quoted cut in a report for a cut of the result', () => {
    const quoted = 'Their log said:\n\n[elided: chars [4096, 9000)]\n\n[preview: chars [9000, 9100)]\nend';
    const result = parseSwarmResult(swarmText([quoted, 'fine']))!;
    expect(result.subagents.map((s) => s.body)).toEqual([quoted, 'fine']);
  });
});

describe('parseSwarmResult', () => {
  it('reads every member of a result whose reports were cut to fit, and the tags they quote', () => {
    const result = parseSwarmResult([
      '<agent_swarm_result>',
      '<summary>completed: 2, aborted: 1</summary>',
      '<resume_hint>Call AgentSwarm with resume_agent_ids using the agent_id values in this result to continue unfinished work.</resume_hint>',
      '<full_reports>',
      'output_path: /home/example/output.log',
      'next_step: Rows marked truncated="true" show only the start of a report. To read the rest, call Read with output_path.',
      '</full_reports>',
      '<subagent agent_id="agent-1" item="a &quot;b&quot;" outcome="completed" truncated="true" lines="9-41">The report…</subagent>',
      '<subagent mode="resume" agent_id="agent-2" outcome="completed">It prints &lt;subagent agent_id="x">hi&lt;/subagent> &amp; a &lt;div></subagent>',
      '<subagent item="c" state="not_started" outcome="aborted" truncated="true" lines="43-43">The user…</subagent>',
      '</agent_swarm_result>',
    ])!;
    expect(result).toMatchObject({ total: 3, completed: 2, aborted: 1 });
    expect(result.subagents).toEqual([
      { agentId: 'agent-1', item: 'a "b"', outcome: 'completed', body: 'The report…' },
      { agentId: 'agent-2', mode: 'resume', outcome: 'completed', body: 'It prints <subagent agent_id="x">hi</subagent> &amp; a &lt;div>' },
      { item: 'c', state: 'not_started', outcome: 'aborted', body: 'The user…' },
    ]);
  });

  it('returns null when the payload is not an agent_swarm_result', () => {
    expect(parseSwarmResult('all done')).toBeNull();
    expect(parseSwarmResult(undefined)).toBeNull();
    expect(parseSwarmResult([])).toBeNull();
  });

  it('parses the summary counts and each subagent outcome', () => {
    const output = [
      '<agent_swarm_result>',
      '<summary>completed: 2, failed: 1</summary>',
      '<subagent item="alpha" agent_id="a1" outcome="completed">first body</subagent>',
      '<subagent item="beta" agent_id="a2" outcome="completed">second body</subagent>',
      '<subagent item="gamma" outcome="failed">boom</subagent>',
      '</agent_swarm_result>',
    ];
    const result = parseSwarmResult(output);
    expect(result).not.toBeNull();
    expect(result?.summary).toBe('completed: 2, failed: 1');
    expect(result?.completed).toBe(2);
    expect(result?.failed).toBe(1);
    expect(result?.aborted).toBe(0);
    expect(result?.total).toBe(3);
    expect(result?.subagents).toEqual([
      { outcome: 'completed', item: 'alpha', agentId: 'a1', body: 'first body' },
      { outcome: 'completed', item: 'beta', agentId: 'a2', body: 'second body' },
      { outcome: 'failed', item: 'gamma', body: 'boom' },
    ]);
  });

  it('unescapes the item attribute and captures the resume hint', () => {
    const text = [
      '<agent_swarm_result>',
      '<summary>completed: 0, failed: 1, aborted: 0</summary>',
      '<resume_hint>Call AgentSwarm with resume_agent_ids using the agent_id values in this result to continue unfinished work.</resume_hint>',
      '<subagent item="a &amp; b" mode="resume" agent_id="a9" state="started" outcome="failed">err</subagent>',
      '</agent_swarm_result>',
    ].join('\n');
    const result = parseSwarmResult(text);
    expect(result?.resumeHint).toContain('resume_agent_ids');
    expect(result?.subagents[0]?.item).toBe('a & b');
    expect(result?.subagents[0]?.mode).toBe('resume');
    expect(result?.subagents[0]?.state).toBe('started');
  });

  it('does not count a literal "<subagent>" tag inside a body as a top-level row', () => {
    const snippet = '<subagent item="nested" outcome="completed">inner body</subagent>';
    const body = 'example result below: ' + snippet;
    const text = `<agent_swarm_result><summary>completed: 1</summary><subagent item="outer" outcome="completed">${body}</subagent></agent_swarm_result>`;
    const result = parseSwarmResult(text);
    expect(result?.subagents).toHaveLength(1);
    expect(result?.subagents[0]?.item).toBe('outer');
    expect(result?.subagents[0]?.body).toContain(snippet);
  });

  it('keeps sibling top-level rows when one body contains a nested subagent snippet', () => {
    const text = [
      '<agent_swarm_result><summary>completed: 2</summary>',
      '<subagent item="a" outcome="completed">A snippet: <subagent item="x" outcome="completed">inner</subagent> done</subagent>',
      '<subagent item="b" outcome="completed">just B</subagent>',
      '</agent_swarm_result>',
    ].join('');
    const result = parseSwarmResult(text);
    expect(result?.subagents.map((s) => s.item)).toEqual(['a', 'b']);
    expect(result?.subagents[0]?.body).toContain('<subagent item="x"');
    expect(result?.subagents[0]?.body).toContain('inner');
    expect(result?.subagents[1]?.body).toBe('just B');
  });
});
