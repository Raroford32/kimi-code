import { startServer, type RunningServer } from '@moonshot-ai/kap-server';
import { call, held, say } from '@moonshot-ai/testkit/model';
import { kapFixtures, type KapFixtures } from '@moonshot-ai/testkit/vitest';
import { expect, onTestFinished, test as base, vi } from 'vitest';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';

import { DaemonKimiWebApi } from '../../../../src/renderer/core/api/daemon/client';
import { conversationToTurns } from '../../../../src/renderer/core/client';
import { initClientApi, resetClientApi, resetKimiClientDeps, setKimiClientDeps, startKimiClient } from '../../../../src/renderer/client/client';
import { useMainConversation, useSessionSelection, useTaskViews } from '../../../../src/renderer/client/composables';
import { ResolveSwarmMembersKey } from '../../../../src/renderer/client/contracts';
import { sessionsStore } from '../../../../src/renderer/client/stores';
import { getEventConn } from '../../../../src/renderer/client/stores/connection';
import SwarmTool from '../../../../src/renderer/features/chat/tool-calls/SwarmTool.vue';
import { createKimiI18n } from '../../../../src/renderer/i18n';

const test = base.extend<KapFixtures<RunningServer>>(kapFixtures({ startServer }));
const UNREACHABLE = 'ws://127.0.0.1:9';

function until(check: () => unknown): Promise<unknown> {
  return vi.waitFor(check, { timeout: 15_000 });
}

function stubPageSocket(): { disconnect(): void; reconnect(): void } {
  const sockets = new Set<WebSocket>();
  let online = true;
  vi.stubGlobal('WebSocket', class extends WebSocket {
    constructor(url: string, protocols?: string[]) {
      super(online ? url : UNREACHABLE, protocols);
      sockets.add(this);
    }
  });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  return {
    disconnect() {
      online = false;
      for (const socket of sockets) socket.close();
    },
    reconnect() {
      online = true;
      getEventConn()!.reconnect();
    },
  };
}

async function shownCard(sessionId: string): Promise<{ count?: string; states: string[] }> {
  const turns = conversationToTurns([...useMainConversation().mainTurnsOf(sessionId)], { sessionId });
  const tool = turns.flatMap((turn) => turn.tools ?? []).find((candidate) => candidate.name === 'AgentSwarm');
  if (tool === undefined) return { states: [] };
  const card = createSSRApp({ render: () => h(SwarmTool, { tool }) });
  card.use(createKimiI18n({ locale: 'en' }));
  card.provide(ResolveSwarmMembersKey, (toolCallId: string) => useTaskViews().swarmMembersByToolCallId.value.get(toolCallId));
  const html = await renderToString(card);
  return {
    count: /class="sw-count"[^>]*>([^<]+)</.exec(html)?.[1],
    states: [...html.matchAll(/class="sw-state[^"]*"[\s\S]*?<span[^>]*>([^<]+)<\/span><\/span>/g)].map((match) => match[1]!),
  };
}

test('a page that lost its connection while a swarm ran counts every member after it comes back', { timeout: 60_000 }, async ({ kap, model }) => {
  const { id } = await kap.createSession({ agentConfig: { swarm_mode: true, permission_mode: 'yolo' } });
  const api = new DaemonKimiWebApi({
    origin: kap.origin,
    identity: { clientId: 'reconnect_test', clientName: 'test', clientVersion: '0.0.0', clientUiMode: 'web' },
    credentialStore: { getToken: () => kap.token },
  });
  const page = stubPageSocket();
  setKimiClientDeps({ t: (key) => key });
  initClientApi(api);
  const stop = startKimiClient();
  onTestFinished(() => {
    stop();
    api.dispose();
    resetClientApi();
    resetKimiClientDeps();
  });

  const items = ['alpha', 'beta', 'gamma'];
  model.script(call('AgentSwarm', { description: 'Check', prompt_template: 'Check {{item}}', items }), say('All checked.'));
  model.lane('subagent').script(...items.map((item) => held(item, say([`${item} is `, 'fine.']), 1)));
  sessionsStore().setSessions([await api.getSession(id)]);
  await useSessionSelection().selectSession(id);
  await kap.prompt(id, 'Check everything.');
  for (const item of items) await model.hold(item).reached();
  await until(async () => expect(await shownCard(id)).toEqual({ count: '0 / 3', states: ['Running', 'Running', 'Running'] }));

  const witness = await kap.connect();
  await witness.subscribe(id);
  page.disconnect();
  model.hold('alpha').release();
  model.hold('beta').release();
  await until(() => expect(witness.frames.filter((frame) => frame.type === 'task' && frame['status'] === 'ended')).toHaveLength(2));
  page.reconnect();
  await until(async () => expect(await shownCard(id)).toMatchObject({ count: '2 / 3' }));
  expect((await shownCard(id)).states.filter((state) => state === 'Running')).toHaveLength(1);

  model.hold('gamma').release();
  await kap.waitIdle(id);
  await until(async () => expect(await shownCard(id)).toEqual({ count: '3 / 3', states: ['Finished', 'Finished', 'Finished'] }));
});
