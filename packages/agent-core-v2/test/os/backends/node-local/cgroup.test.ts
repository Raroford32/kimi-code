import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { cgroupMemoryLimit } from '#/os/backends/node-local/cgroup';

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
      const file = join(root, 'fs', path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, `${text}\n`);
    }
    return cgroupMemoryLimit({ membershipFile, root: join(root, 'fs') });
  }

  it.each<{ where: string; membership: string; files: Readonly<Record<string, string>>; limit: number }>([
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
