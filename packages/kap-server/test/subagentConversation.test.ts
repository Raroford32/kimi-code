import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CoreLoopEvent, getLiveSessionById } from '@moonshot-ai/agent-core-v2';
import { ToolUpdated } from '@moonshot-ai/agent-core-v2/agent/toolExecutor/toolExecutorEvents';
import { ISessionEventBus } from '@moonshot-ai/agent-core-v2/app/event/eventBus';
import type { KapFrame, KapItem, KapSession, KapSocket } from '@moonshot-ai/testkit/kap';
import { agent, bash, held, say, type Step } from '@moonshot-ai/testkit/model';
import { kapFixtures, type KapFixtures } from '@moonshot-ai/testkit/vitest';
import { expect, test as base } from 'vitest';

import { type RunningServer, startServer } from '../src/start';
import { PRODUCT_DEFAULT_READ_MODEL } from './helpers/readModel';

type Fixtures = KapFixtures<RunningServer>;

const test = base.extend<Fixtures>(kapFixtures({
  startServer,
  env: PRODUCT_DEFAULT_READ_MODEL,
  config: { defaultPermissionMode: 'yolo' },
  verifyInvariants: true,
}));

function subagentProduces(kap: Fixtures['kap'], session: KapSession, text: string): Promise<void> {
  const bus = getLiveSessionById(kap.server.core.accessor, session.id)!.accessor.get(ISessionEventBus);
  return new Promise((resolve) => {
    let produced = '';
    const add = (piece: string): void => {
      produced += piece;
      if (!produced.includes(text)) return;
      for (const subscription of subscriptions) subscription.dispose();
      resolve();
    };
    const subscriptions = [
      bus.subscribe(ToolUpdated, (event) => { add(event.output?.text ?? ''); }),
      bus.subscribe(CoreLoopEvent, ({ agentId, event }) => {
        if (agentId !== 'main' && event.type === 'llm.delta.part' && event.part.type === 'text') add(event.part.text);
      }),
    ];
  });
}

async function delegate({ kap, model }: Fixtures, session: KapSession, ...steps: Step[]): Promise<string> {
  model.script(agent({ prompt: 'work', description: 'child' }), say('all done'));
  model.lane('subagent').script(...steps);
  const main = await kap.connect();
  await main.subscribe(session.id);
  await kap.prompt(session.id, 'delegate this');
  const task = await main.waitFor((frame) => frame.type === 'task' && typeof frame['child_agent_id'] === 'string');
  return String(task['child_agent_id']);
}

function firstPageItems(socket: KapSocket, agentId: string): readonly KapItem[] {
  const page = socket.frames.find((frame): frame is KapFrame & { turns: { items: KapItem[] }[] } => frame.type === 'turns' && frame['agent_id'] === agentId);
  return page!.turns.at(-1)!.items;
}

test('shows what a command of a subagent already printed when its conversation is opened while the command runs', async ({ kap, model }) => {
  const session = await kap.createSession();
  const printed = subagentProduces(kap, session, 'first 漢字\n');
  const child = await delegate({ kap, model }, session,
    bash("printf 'first 漢字\\n'; while [ ! -e go ]; do sleep 0.02; done; printf 'second\\n'"),
    say('built'),
  );
  await printed;

  const late = await kap.connect();
  await late.subscribe(session.id, { agentIds: [child] });
  expect(firstPageItems(late, child).at(-1)).toMatchObject({
    type: 'tool_call',
    name: 'Bash',
    status: 'running',
    output: 'first 漢字\n',
    fields: { task: { kind: 'process' } },
  });
  await writeFile(join(session.cwd, 'go'), '');
  await kap.waitIdle(session.id);
  await expect.poll(() => late.turns(session.id, child).at(-1)).toMatchObject({
    status: 'ended',
    items: [{}, { output: 'first 漢字\nsecond\n', status: 'ended' }, { text: 'built' }],
  });
});

test('shows what a subagent already wrote when its conversation is opened while it answers', async ({ kap, model }) => {
  const session = await kap.createSession();
  const wrote = subagentProduces(kap, session, 'Half ');
  const child = await delegate({ kap, model }, session, held('rest', say(['Half ', 'an answer']), 1));
  await wrote;

  const late = await kap.connect();
  await late.subscribe(session.id, { agentIds: [child] });
  expect(firstPageItems(late, child).at(-1)).toMatchObject({ type: 'assistant_message', status: 'running', text: 'Half ' });
  model.hold('rest').release();
  await kap.waitIdle(session.id);
  await expect.poll(() => late.turns(session.id, child).at(-1)).toMatchObject({
    status: 'ended',
    items: [{}, { text: 'Half an answer', status: 'ended' }],
  });
});
