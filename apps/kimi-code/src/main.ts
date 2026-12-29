import { isSshAskpassEnvironment, runSshAskpass } from '@moonshot-ai/kimi-code-sdk/ssh-askpass';

import { isExecServerArgv, runExecServerCommand } from './cli/exec-server';
import { isServerArgv, isSupervisedServer, restoreServerEnv, superviseServer } from './cli/sub/web/supervisor';

if (isSshAskpassEnvironment()) {
  delete process.env['OSC7577_TOKEN'];
  void runSshAskpass().then((code) => {
    process.exitCode = code;
  });
} else if (isExecServerArgv(process.argv)) {
  delete process.env['OSC7577_TOKEN'];
  void runExecServerCommand('stdio').then((code) => {
    process.exitCode = code;
  });
} else if (isServerArgv(process.argv) && !isSupervisedServer()) {
  superviseServer(() => void startTerminalOrCommand());
} else {
  restoreServerEnv();
  void startTerminalOrCommand();
}

async function startTerminalOrCommand(): Promise<void> {
  const { showEarlyInput } = await import('./early-input/show');
  await showEarlyInput();
  const { getEarlyInput } = await import('./early-input/slot');
  const early = getEarlyInput();
  if (early !== undefined) await loadInSlices(early);
  const { main } = await import('./cli/main');
  await early?.drawWaitingKeys();
  main();
}

async function loadInSlices(early: { drawWaitingKeys(): Promise<void> }): Promise<void> {
  const slices = [
    () => import('@moonshot-ai/agent-core-v2'),
    () => import('@moonshot-ai/kimi-code-sdk'),
    () => import('./tui/index'),
  ];
  for (const load of slices) {
    await early.drawWaitingKeys();
    await load();
  }
  await early.drawWaitingKeys();
}
