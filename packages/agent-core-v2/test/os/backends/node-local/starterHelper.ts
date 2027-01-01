import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { helperFromChildProcess, ProcessStarter, type ProcessStarterOptions } from '#/os/backends/node-local/processStarter';
import type { StarterReply } from '#/os/backends/node-local/processStarterProtocol';

const HELPER_ENTRY = fileURLToPath(new URL('./fixtures/starterHelper.ts', import.meta.url));

export interface RunningStarter {
  readonly starter: ProcessStarter;
  readonly helper: ChildProcess;
  stop(): Promise<void>;
}

export async function startStarter(options?: ProcessStarterOptions): Promise<RunningStarter> {
  const helper = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), HELPER_ENTRY], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    serialization: 'advanced',
  });
  const starter = new ProcessStarter(() => helperFromChildProcess(helper), options);
  starter.prepare();
  await once(helper, 'message');
  return {
    starter,
    helper,
    stop: async () => {
      if (helper.exitCode !== null || helper.signalCode !== null) return;
      const ended = once(helper, 'exit');
      if (helper.connected) {
        helper.disconnect();
        // Node waits for the rest of a half-read message before it closes the connection, but then never reports that message.
        helper.emit('message', { type: 'pong' } satisfies StarterReply);
      } else {
        helper.kill('SIGKILL');
      }
      await ended;
    },
  };
}
