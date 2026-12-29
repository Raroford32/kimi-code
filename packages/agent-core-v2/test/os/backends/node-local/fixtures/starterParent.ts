import { once } from 'node:events';

import { HostProcessService } from '#/os/backends/node-local/hostProcessService';

import { startStarter } from '../starterHelper';

setInterval(() => {}, 60_000);
const [keep, dir] = process.argv.slice(2);
const { starter, helper } = await startStarter();
starter.setKeepCommands(keep === 'true');
const processes = new HostProcessService({ starter });

const pidsFrom = async (script: string, agentCommand: boolean): Promise<number[]> => {
  const proc = await processes.spawn('sh', ['-c', script], { agentCommand, cwd: dir });
  const [line] = (await once(proc.stdout, 'data')) as [Buffer];
  return [proc.pid, ...String(line).trim().split(' ').map(Number)];
};

const [running, child] = await pidsFrom('sleep 120 & echo $!; wait', true);
const [, leftover] = await pidsFrom('sleep 120 > /dev/null 2>&1 & echo $!', true);
const [, hook] = await pidsFrom('sleep 120 > /dev/null 2>&1 & echo $!', false);
process.stdout.write(`${JSON.stringify({ helper: helper.pid, running, child, leftover, hook })}\n`);
