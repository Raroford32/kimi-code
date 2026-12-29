import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { join } from 'pathe';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readFinishedLog, readLogText } from '#/agent/tools/os/bash/commandLog';

describe('the log of a finished command', () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'command-log-'));
    path = join(dir, 'output.log');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const damaged = Buffer.concat([Buffer.from('a漢🌏\n'.repeat(40_000)), Buffer.from([0xf0, 0x9f, 0x41, 0xe6, 0xff]), Buffer.from('🌏'.repeat(70_000)), Buffer.from([0xf0, 0x9f, 0x8c])]);

  it('reads the same text in pieces as in one', async () => {
    await writeFile(path, damaged);
    const text = damaged.toString('utf8');
    const { builder, sizeBytes } = await readFinishedLog(path);
    expect(sizeBytes).toBe(damaged.byteLength);
    expect(builder.nChars).toBe(text.length);
    expect(await builder.ok().spill?.readWhole?.()).toBe(text);
    expect(await readLogText(path, 100_001)).toBe(text.slice(0, 100_001));
  });

  it('reads no more than a result may retain and reports the size of the whole file', async () => {
    const line = `${'漢'.repeat(33)}\n`;
    await writeFile(path, line.repeat(120_000));
    const { builder, sizeBytes } = await readFinishedLog(path);
    expect(sizeBytes).toBe(12_000_000);
    expect(builder.nChars).toBe(line.length * 100_000);
    expect(String(builder.ok().output).length).toBeLessThan(55_000);
  });

  it.each(['missing', 'empty'])('has no output when the file is %s', async (what) => {
    if (what === 'empty') await writeFile(path, '');
    const { builder, sizeBytes } = await readFinishedLog(path);
    expect([builder.ok('Done').output, sizeBytes]).toEqual(['Done.', 0]);
  });
});
