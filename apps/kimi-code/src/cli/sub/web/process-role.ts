import { serveProcessStarter } from '@moonshot-ai/agent-core-v2/os/backends/node-local/processStarterHost';

import { START_COMMANDS_COMMAND } from '#/constant/names';

import { superviseServerCommand } from './supervisor';

export function startInProcessRole(startApp: () => void): void {
  if (process.argv[2] === START_COMMANDS_COMMAND) serveProcessStarter();
  else superviseServerCommand(startApp);
}
