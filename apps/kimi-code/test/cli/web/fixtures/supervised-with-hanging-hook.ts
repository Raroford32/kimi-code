import { startInProcessRole } from '#/cli/sub/web/process-role';
import { restoreServerEnv } from '#/cli/sub/web/supervisor';

startInProcessRole(() => {
  restoreServerEnv();
  void import('./foreground-with-hanging-hook');
});
