import { join } from 'node:path';

import { asRoot, CGROUP_ENTRY_ENV, CGROUP_ENV } from '#/load/memory-cgroup';

const dir = process.env[CGROUP_ENV]!;
const entry = process.env[CGROUP_ENTRY_ENV]!;
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== CGROUP_ENV && name !== CGROUP_ENTRY_ENV));

asRoot(`echo ${process.pid} > ${join(dir, 'cgroup.procs')}`);
process.execve!(process.execPath, [process.execPath, ...process.execArgv, entry, ...process.argv.slice(2)], env);
