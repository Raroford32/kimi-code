import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { clipSwarmResult, renderSwarmResult, type SwarmMemberResult } from '#/features/swarm/tools/agent-swarm/swarmResult';

interface Row {
  readonly attributes: Readonly<Record<string, string>>;
  readonly report: string;
  readonly source: string;
}

function rowsOf(text: string): Row[] {
  return [...text.matchAll(/<subagent ([^>]*)>([\s\S]*?)<\/subagent>/g)].map(([source, attributes, report]) => ({
    attributes: Object.fromEntries([...attributes!.matchAll(/([a-z_]+)="([^"]*)"/g)].map(([, name, value]) => [name, value])),
    report: report!,
    source,
  }));
}

const completed = (index: number, result: string): SwarmMemberResult => ({
  agentId: `agent-${index}`, item: `src/module-${index}.ts`, status: 'completed', result,
});
const reportText = fc.array(
  fc.oneof(
    fc.string({ unit: 'grapheme', maxLength: 60 }),
    fc.constantFrom('\n', '\r\n', '<subagent', '<subagent agent_id="x">', '</subagent>', '</agent_swarm_result>', '<summary>failed: 9</summary>', '😀'.repeat(40)),
  ),
  { maxLength: 30 },
).map((parts) => parts.join(''));
const member: fc.Arbitrary<SwarmMemberResult> = fc.record({
  agentId: fc.option(fc.constantFrom('agent-1', 'agent-20', 'agent-300'), { nil: undefined }),
  item: fc.option(fc.string({ unit: 'grapheme', maxLength: 400 }), { nil: undefined }),
  mode: fc.constantFrom('resume' as const, undefined),
  status: fc.constantFrom('completed' as const, 'failed' as const, 'aborted' as const),
  state: fc.constantFrom('started' as const, 'not_started' as const, undefined),
  result: reportText,
  error: reportText,
});

describe('a clipped swarm result', () => {
  it('keeps one row per subagent in order, stays within its size, and points at the full rows, whatever the reports contain', () => {
    fc.assert(fc.property(fc.array(member, { minLength: 1, maxLength: 40 }), fc.integer({ min: 0, max: 20_000 }), (members, maxChars) => {
      const full = renderSwarmResult(members);
      const fullRows = rowsOf(full);
      const clipped = clipSwarmResult(members, maxChars, '/tasks/output.log');
      const rows = rowsOf(clipped);

      expect(fullRows).toHaveLength(members.length);
      expect(rows.map(({ attributes }) => [attributes['agent_id'], attributes['outcome']])).toEqual(
        members.map(({ agentId, status }) => [agentId, status]),
      );
      const smallest = clipSwarmResult(members, 0, '/tasks/output.log').length;
      expect(clipped.length).toBeLessThanOrEqual(Math.max(maxChars, smallest));
      const lines = full.split('\n');
      const linesAt = (range: string): string => {
        const [first, last] = range.split('-').map(Number) as [number, number];
        return lines.slice(first - 1, last).join('\n');
      };
      expect(rows.map(({ attributes, report }) => (attributes['truncated'] === undefined ? report : linesAt(attributes['lines']!)))).toEqual(
        fullRows.map(({ report, source }, index) => (rows[index]!.attributes['truncated'] === undefined ? report : source)),
      );
    }), { seed: 1027, numRuns: 300 });
  });

  it.each([127, 500, 1000])('gives %i subagents equal room, and what short reports leave over goes to the long ones', (count) => {
    const short = 'No problems found.';
    const members = Array.from({ length: count }, (_, index) => completed(index, index % 2 === 0 ? short : 'x'.repeat(2_000 + index)));
    const bare = renderSwarmResult(members.map(({ agentId, item, status }) => ({ agentId, item, status }))).length;
    const rows = rowsOf(clipSwarmResult(members, bare + count * 300, '/tasks/output.log'));

    expect(rows).toHaveLength(count);
    expect(rows.filter((_, index) => index % 2 === 0).every(({ report, attributes }) => report === short && attributes['truncated'] === undefined)).toBe(true);
    const long = rows.filter((_, index) => index % 2 === 1).map(({ report }) => report.length);
    expect(Math.min(...long)).toBeGreaterThan(500);
    expect(Math.max(...long) - Math.min(...long)).toBeLessThan(10);
  });

  it('shortens an item only in the clipped result, so the saved file still names it in full', () => {
    const item = 'Review the whole request path. '.repeat(20);
    const members = [{ ...completed(1, 'y'.repeat(500)), item }];
    expect(renderSwarmResult(members)).toContain(item);
    expect(rowsOf(clipSwarmResult(members, 100, '/tasks/output.log'))[0]!.attributes['item']).toHaveLength(201);
  });
});
