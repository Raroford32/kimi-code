import { startInProcessRole } from './cli/sub/web/process-role';
import { getVersion } from './cli/version';
import { startCompileCache } from './native/compile-cache';

startInProcessRole(() => {
  try {
    startCompileCache(getVersion());
  } catch {}
  void import(new URL('app.mjs', import.meta.url).href);
});
