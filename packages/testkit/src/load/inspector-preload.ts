import { writeFileSync } from 'node:fs';
import inspector from 'node:inspector';
import { join } from 'node:path';

const dir = process.env['TESTKIT_INSPECTOR_DIR'];
if (dir !== undefined && dir !== '') {
  inspector.open(0, '127.0.0.1');
  writeFileSync(join(dir, `inspector-${process.pid}.url`), inspector.url() ?? '');
}
