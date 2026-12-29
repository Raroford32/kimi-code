import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { cgroupMemoryLimit } from '#/cli/sub/web/cgroup';
import { BYTES_PER_MB, withServerHeapLimit } from '#/cli/sub/web/heap-limit';

const MACHINE = 64_000 * BYTES_PER_MB;

describe('heap limit of the web server', () => {
  it.each([
    { given: 'nothing', nodeOptions: '', execArgv: [], expected: { nodeOptions: '--max-old-space-size=32000', execArgv: [] } },
    {
      given: 'unrelated Node options',
      nodeOptions: '--use-openssl-ca',
      execArgv: ['--import', 'file:///loader.mjs'],
      expected: { nodeOptions: '--use-openssl-ca --max-old-space-size=32000', execArgv: ['--import', 'file:///loader.mjs'] },
    },
    ...['--max-old-space-size=3000', '--max_old_space_size=3000', '--max-old-space-size-percentage=60', '--max-heap-size=3000'].flatMap((flag) => [
      { given: `${flag} in NODE_OPTIONS`, nodeOptions: `--use-openssl-ca ${flag}`, execArgv: [], expected: { nodeOptions: `--use-openssl-ca ${flag}`, execArgv: [] } },
      { given: `${flag} on the command line`, nodeOptions: '', execArgv: [flag], expected: { nodeOptions: '', execArgv: [flag] } },
    ]),
  ])('uses half of the memory unless the user set a limit: $given', ({ nodeOptions, execArgv, expected }) => {
    expect(withServerHeapLimit({ nodeOptions, execArgv }, undefined, MACHINE)).toEqual(expected);
  });

  it.each([
    { setting: '9000', expected: { nodeOptions: '--use-openssl-ca --max-old-space-size=9000', execArgv: ['--no-warnings'] } },
    { setting: '0', expected: { nodeOptions: '--max-old-space-size=3000 --use-openssl-ca', execArgv: ['--max-heap-size=4000', '--no-warnings'] } },
    { setting: ' ', expected: { nodeOptions: '--max-old-space-size=3000 --use-openssl-ca', execArgv: ['--max-heap-size=4000', '--no-warnings'] } },
  ])('lets KIMI_CODE_SERVER_MAX_HEAP_MB=$setting decide over the Node options', ({ setting, expected }) => {
    const flags = { nodeOptions: '--max-old-space-size=3000 --use-openssl-ca', execArgv: ['--max-heap-size=4000', '--no-warnings'] };

    expect(withServerHeapLimit(flags, setting, MACHINE)).toEqual(expected);
  });

  it.each(['-1', '1.5', '8G'])('refuses KIMI_CODE_SERVER_MAX_HEAP_MB=%s', (setting) => {
    expect(() => withServerHeapLimit({ nodeOptions: '', execArgv: [] }, setting, MACHINE)).toThrow(`KIMI_CODE_SERVER_MAX_HEAP_MB must be a non-negative integer, got "${setting}".`);
  });
});

describe('memory limit of the control group', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cgroup-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function limitIn(membership: string, files: Readonly<Record<string, string>>): Promise<number> {
    const membershipFile = join(root, 'membership');
    await writeFile(membershipFile, membership);
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(root, 'fs', path, '..'), { recursive: true });
      await writeFile(join(root, 'fs', path), `${text}\n`);
    }
    return cgroupMemoryLimit({ membershipFile, root: join(root, 'fs') });
  }

  it.each([
    { where: 'its own group', membership: '0::/user.slice/kimi.service\n', files: { 'user.slice/kimi.service/memory.max': '4000', 'user.slice/memory.max': 'max' }, limit: 4_000 },
    { where: 'a group above it', membership: '0::/user.slice/kimi.service\n', files: { 'user.slice/kimi.service/memory.max': 'max', 'user.slice/memory.max': '3000' }, limit: 3_000 },
    { where: 'the threshold of a group above it', membership: '0::/user.slice/kimi.service\n', files: { 'user.slice/kimi.service/memory.max': '4000', 'user.slice/memory.high': '2000' }, limit: 2_000 },
    { where: 'a container that sees itself as the root', membership: '0::/\n', files: { 'memory.max': '5000' }, limit: 5_000 },
    { where: 'nowhere', membership: '0::/user.slice\n', files: { 'user.slice/memory.max': 'max' }, limit: Number.POSITIVE_INFINITY },
    { where: 'a system without unified groups', membership: '4:memory:/user.slice\n', files: { 'memory.max': '5000' }, limit: Number.POSITIVE_INFINITY },
  ])('finds the limit set on $where', async ({ membership, files, limit }) => {
    await expect(limitIn(membership, files)).resolves.toBe(limit);
  });
});
