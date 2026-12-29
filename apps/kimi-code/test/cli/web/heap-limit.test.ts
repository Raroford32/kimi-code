import { describe, expect, it } from 'vitest';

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
