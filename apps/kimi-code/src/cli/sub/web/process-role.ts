import { serveProcessStarter, startFileThreads } from '@moonshot-ai/agent-core-v2/host-process';

import { START_COMMANDS_COMMAND } from '#/constant/names';

import { superviseServerCommand } from './supervisor';

export function startInProcessRole(startApp: () => void): void {
  if (process.argv[2] === START_COMMANDS_COMMAND) serveProcessStarter();
  else {
    superviseServerCommand(() => {
      startFileThreads();
      startApp();
    });
  }
}
