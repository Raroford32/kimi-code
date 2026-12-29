import { agent, say, type FakeModel } from '@moonshot-ai/testkit/model';
import type { KapHarness } from '@moonshot-ai/testkit/kap';
import { kapFixtures, type KapFixtures } from '@moonshot-ai/testkit/vitest';
import { expect, test as base, vi } from 'vitest';

import {
  getLiveSessionById,
  IAgentLifecycleService,
  ISessionMetadata,
  ISessionSubagentScopeCacheService,
  MAIN_AGENT_ID,
} from '@moonshot-ai/agent-core-v2';

import { startServer, type RunningServer } from '../src/start';

const test = base.extend<KapFixtures<RunningServer>>(kapFixtures({ startServer, config: { defaultPermissionMode: 'yolo' } }));

function session(kap: KapHarness<RunningServer>, sessionId: string) {
  return getLiveSessionById(kap.server.core.accessor, sessionId)!.accessor;
}

function loadedSubagents(kap: KapHarness<RunningServer>, sessionId: string): string[] {
  return session(kap, sessionId)
    .get(IAgentLifecycleService)
    .list()
    .map(({ agentId }) => agentId)
    .filter((agentId) => agentId !== MAIN_AGENT_ID)
    .toSorted();
}

async function runSubagent(kap: KapHarness<RunningServer>, model: FakeModel, sessionId: string, name: string, resume?: string): Promise<string> {
  const registered = async (): Promise<string[]> => Object.keys((await session(kap, sessionId).get(ISessionMetadata).read()).agents ?? {});
  const before = await registered();
  model.script(agent({ description: name, prompt: `Report ${name}.`, resume }), say('Reported.'));
  model.lane('subagent').script(say(`${name} is fine.`));
  await kap.prompt(sessionId, `Check ${name}.`);
  await kap.waitIdle(sessionId);
  return (await registered()).find((agentId) => !before.includes(agentId)) ?? resume!;
}

test('a finished subagent stays loaded while a client shows it and is released after the last client has left', { timeout: 60_000 }, async ({ kap, model }) => {
  vi.stubEnv('KIMI_CODE_SUBAGENT_SCOPE_CACHE_SIZE', '1');
  const { id } = await kap.createSession();
  const loaded = async (...agentIds: string[]): Promise<void> => {
    await vi.waitFor(() => {
      expect(loadedSubagents(kap, id)).toEqual(agentIds.toSorted());
    });
  };
  const shown = await runSubagent(kap, model, id, 'alpha');
  await loaded(await runSubagent(kap, model, id, 'beta'));

  vi.spyOn(session(kap, id).get(ISessionSubagentScopeCacheService), 'lookedUp').mockImplementation(() => {});
  const [first, second] = [await kap.connect(), await kap.connect()];
  for (const client of [first, second]) {
    await client.subscribe(id, { agentIds: [shown] });
    expect(JSON.stringify(client.turns(id, shown))).toContain('alpha is fine.');
  }
  await loaded(shown, await runSubagent(kap, model, id, 'gamma'));

  await first.close();
  await loaded(shown, await runSubagent(kap, model, id, 'delta'));

  await second.command({ type: 'unsubscribe', session_id: id, agent_ids: [shown] });
  await loaded(await runSubagent(kap, model, id, 'epsilon'));
});

test('a released subagent keeps its history for a client that connects again and for the next run', { timeout: 60_000 }, async ({ kap, model }) => {
  vi.stubEnv('KIMI_CODE_SUBAGENT_SCOPE_CACHE_SIZE', '1');
  const { id } = await kap.createSession();
  const released = await runSubagent(kap, model, id, 'alpha');
  const before = await kap.connect();
  await before.subscribe(id, { agentIds: [MAIN_AGENT_ID] });
  await runSubagent(kap, model, id, 'beta');
  await vi.waitFor(() => {
    expect(loadedSubagents(kap, id)).not.toContain(released);
  });
  await before.close();

  const after = await kap.connect();
  await after.subscribe(id, { agentIds: [MAIN_AGENT_ID, released] });
  expect(JSON.stringify(after.turns(id, released))).toContain('alpha is fine.');

  await runSubagent(kap, model, id, 'alpha again', released);

  expect(model.requests('subagent').at(-1)!.texts('user').filter((text) => text.startsWith('Report '))).toEqual(['Report alpha.', 'Report alpha again.']);
  expect(after.turns(id, released)).toHaveLength(2);
  expect(JSON.stringify(after.turns(id, released))).toContain('alpha again is fine.');
});
