import { isServerArgv, isSupervisedServer, superviseServer } from './cli/sub/web/supervisor';
import { getVersion } from './cli/version';
import { startCompileCache } from './native/compile-cache';

if (isServerArgv(process.argv) && !isSupervisedServer()) superviseServer(startApp);
else startApp();

function startApp(): void {
  try {
    startCompileCache(getVersion());
  } catch {}
  void import(new URL('app.mjs', import.meta.url).href);
}
