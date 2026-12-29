import type { KapFrame, KapSocket } from '@moonshot-ai/testkit/kap';
import { bash, say } from '@moonshot-ai/testkit/model';
import { kapFixtures, type KapFixtures } from '@moonshot-ai/testkit/vitest';
import { expect, test as base, vi } from 'vitest';
import type { WebSocket } from 'ws';

import { type RunningServer, startServer } from '../src/start';
import { PRODUCT_DEFAULT_READ_MODEL } from './helpers/readModel';

type Fixtures = KapFixtures<RunningServer>;

const MIB = 1024 * 1024;
const PRINTED = 6 * MIB;

const test = base.extend<Fixtures>(kapFixtures({
  startServer,
  env: PRODUCT_DEFAULT_READ_MODEL,
  config: { defaultPermissionMode: 'manual' },
  verifyInvariants: true,
}));

async function connectAndStopReading(kap: Fixtures['kap'], sessionId: string): Promise<{ readonly client: KapSocket; readonly readAgain: () => void }> {
  const client = await kap.connect();
  await client.subscribe(sessionId);
  const connection = [...kap.server.connectionRegistry.values()].at(-1) as unknown as { readonly socket: WebSocket };
  const unread = vi.spyOn(connection.socket, 'bufferedAmount', 'get').mockReturnValue(Number.MAX_SAFE_INTEGER);
  return { client, readAgain: () => { unread.mockRestore(); } };
}

test('a client that stopped reading leaves little behind in the server and still ends up with everything that happened', async ({ kap, model }) => {
  const session = await kap.createSession();
  model.script(bash(`touch built; head -c ${PRINTED} /dev/zero | tr '\\0' x | fold -w 99`), say('done'));
  const { client, readAgain } = await connectAndStopReading(kap, session.id);
  const before = client.mark();

  await kap.prompt(session.id, 'build it');
  await kap.waitIdle(session.id, {
    onInteraction: async ({ interaction_id }) => {
      await kap.answer(session.id, interaction_id, { kind: 'approval', decision: 'approved' });
    },
  });
  expect(client.frames.slice(before)).toEqual([]);

  readAgain();
  const turns = await kap.turns(session.id);
  await expect.poll(() => client.turns(session.id)).toEqual(turns);
  expect(turns.at(-1)).toMatchObject({ status: 'ended', items: [{ text: 'build it' }, { name: 'Bash', status: 'ended' }, { text: 'done' }] });
  const missed = client.frames.slice(before);
  const interactions = missed.filter((frame: KapFrame) => frame.type === 'interaction');
  expect(interactions).toMatchObject([{ kind: 'approval', status: 'pending' }, { kind: 'approval', status: 'ended', outcome: 'approved' }]);
  expect(JSON.stringify(missed).length).toBeLessThan(PRINTED / 2);
});
