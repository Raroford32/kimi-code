import { spawn } from 'node:child_process';
import { isSea } from 'node:sea';

import { HostProcessService } from '@moonshot-ai/agent-core-v2/os/backends/node-local/hostProcessService';
import { helperFromChildProcess, ProcessStarter } from '@moonshot-ai/agent-core-v2/os/backends/node-local/processStarter';
import { log } from '@moonshot-ai/kimi-code-sdk';

import { START_COMMANDS_COMMAND } from '#/constant/names';

import { isSupervisedServer } from './supervisor';

export const COMMAND_PRIORITY_ENV = 'KIMI_CODE_SERVER_COMMAND_PRIORITY';

export interface ServerProcesses {
  readonly service: HostProcessService;
  setKeepCommands(keep: boolean): void;
}

export function createServerProcesses(env: NodeJS.ProcessEnv = process.env): ServerProcesses {
  const starter = process.platform === 'linux' && isSupervisedServer() ? createCommandStarter() : undefined;
  return {
    service: new HostProcessService({ starter, yieldingAgentCommands: parseCommandPriority(env[COMMAND_PRIORITY_ENV]) === 'low' }),
    setKeepCommands: (keep) => starter?.setKeepCommands(keep),
  };
}

function createCommandStarter(): ProcessStarter {
  const execArgv = process.execArgv.filter((flag) => !flag.startsWith('--inspect'));
  const args = [...(isSea() ? [] : [...execArgv, process.argv[1]!]), START_COMMANDS_COMMAND];
  const starter = new ProcessStarter(
    () => helperFromChildProcess(spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced' })),
    { onLost: (reason) => log.warn('command helper lost; the server starts commands itself for now', { reason }) },
  );
  starter.prepare();
  return starter;
}

function parseCommandPriority(raw: string | undefined): 'low' | 'normal' {
  const value = raw?.trim().toLowerCase() ?? '';
  if (value === '' || value === 'low') return 'low';
  if (value === 'normal') return 'normal';
  throw new Error(`${COMMAND_PRIORITY_ENV} must be "low" or "normal", got ${JSON.stringify(raw)}.`);
}
