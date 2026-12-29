import { startSupervised } from './cli/sub/web/supervisor';
import { getVersion } from './cli/version';
import { startCompileCache } from './native/compile-cache';

startSupervised(() => {
  try {
    startCompileCache(getVersion());
  } catch {}
  void import(new URL('app.mjs', import.meta.url).href);
});
