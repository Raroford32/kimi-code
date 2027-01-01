import { clipSwarmResult, renderSwarmResult, type SwarmMemberResult } from '@moonshot-ai/agent-core-v2/features/swarm/tools/agent-swarm/swarmResult';
import { expect, it } from 'vitest';

import { buildSwarmCardRows, swarmRosterOf } from '../../src/renderer/core/client';
import { parseSwarmResult } from '../../src/renderer/core/lib';

const QUOTED_TAG = 'The tool starts each row with `<subagent agent_id=` and never closes it here.';
const members: SwarmMemberResult[] = Array.from({ length: 1000 }, (_, index) => ({
  agentId: `agent-${index}`,
  item: `src/module-${index}.ts`,
  status: index % 100 === 0 ? 'failed' : 'completed',
  result: index % 3 === 0 ? QUOTED_TAG : `Report ${index}. `.repeat(200),
  error: 'Subagent timed out.',
}));

it.each([
  ['whole', renderSwarmResult(members)],
  ['clipped', clipSwarmResult(members, 300_000, '/tasks/output.log')],
  ['clipped without a saved file', clipSwarmResult(members, 300_000, undefined)],
])('lists every subagent of a %s result, also when a report quotes a row of its own', (_name, text) => {
  const parsed = parseSwarmResult(text)!;

  expect(parsed).toMatchObject({ completed: 990, failed: 10, aborted: 0, total: 1000 });
  expect(parsed.subagents.map(({ agentId, item, outcome }) => [agentId, item, outcome])).toEqual(
    members.map(({ agentId, item, status }) => [agentId, item, status]),
  );
});

it('shows every subagent of a reopened swarm in its place, also when the result lists only some of them', () => {
  const text = clipSwarmResult(members, 20_000, '/tasks/output.log', 20_000);
  const result = parseSwarmResult(text)!;
  expect(result.subagents.length).toBeLessThan(500);

  const roster = swarmRosterOf({ description: 'Check modules', prompt_template: 'Check {{item}}.', items: members.map(({ item }) => item) });
  const rows = buildSwarmCardRows({ members: [], result, roster, running: false });
  expect(rows.map(({ number, name, phase }) => [number, name, phase])).toEqual(members.map(({ item, status }, index) => [index + 1, item, status]));
});
