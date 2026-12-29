import { writeFileSync } from 'node:fs';
import inspector from 'node:inspector';
import { join } from 'node:path';
import { isMainThread } from 'node:worker_threads';

const dir = process.env['TESTKIT_INSPECTOR_DIR'];
if (isMainThread && dir !== undefined && dir !== '') {
  inspector.open(0, '127.0.0.1');
  writeFileSync(join(dir, `inspector-${process.pid}.url`), inspector.url() ?? '');
}
