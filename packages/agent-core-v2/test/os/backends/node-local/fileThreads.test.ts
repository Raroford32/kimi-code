import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it, onTestFinished } from 'vitest';

import { FILE_THREADS_ENV, fileThreadsFor } from '#/os/backends/node-local/fileThreads';

const MODULE = pathToFileURL(join(import.meta.dirname, '../../../../src/os/backends/node-local/fileThreads.ts')).href;

const WAITS_IN_40_FILE_OPERATIONS = `
  import { open, openSync, stat } from 'node:fs';
  import { startFileThreads } from ${JSON.stringify(MODULE)};

  const [pipe] = process.argv.slice(1);
  startFileThreads();
  for (let index = 0; index < 40; index += 1) open(pipe, 'r', () => {});
  const getsThrough = await new Promise((resolve) => {
    stat('.', () => { resolve(true); });
    setTimeout(resolve, 1_000, false).unref();
  });
  console.log(JSON.stringify({ getsThrough, inherited: process.env.${FILE_THREADS_ENV} ?? null }));
  openSync(pipe, 'r+');
`;

function runProgram(env: Readonly<Record<string, string>>): unknown {
  const directory = mkdtempSync(join(tmpdir(), 'kimi-file-threads-'));
  onTestFinished(() => { rmSync(directory, { recursive: true, force: true }); });
  const pipe = join(directory, 'pipe');
  execFileSync('mkfifo', [pipe]);
  const { [FILE_THREADS_ENV]: _own, ...inherited } = process.env;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', WAITS_IN_40_FILE_OPERATIONS, pipe], { env: { ...inherited, ...env }, encoding: 'utf8' });
  return JSON.parse(output);
}

describe('the threads for file operations', () => {
  it.each([[1, 64], [16, 64], [17, 68], [128, 512], [1_000, 1_024]])('on a machine with %i CPUs are %i', (cpus, threads) => {
    expect(fileThreadsFor(cpus)).toBe(threads);
  });

  it.skipIf(process.platform === 'win32')('let an operation through while forty others wait, and commands do not inherit the setting', () => {
    expect(runProgram({})).toEqual({ getsThrough: true, inherited: null });
  });

  it.skipIf(process.platform === 'win32')('are as many as the user says', () => {
    expect(runProgram({ [FILE_THREADS_ENV]: '4' })).toEqual({ getsThrough: false, inherited: '4' });
  });
});
