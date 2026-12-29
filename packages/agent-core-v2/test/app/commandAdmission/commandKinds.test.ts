import { expect, it } from 'vitest';

import { BashParserService } from '#/app/bashParser/bashParserService';
import { commandKinds } from '#/app/commandAdmission/commandKinds';

const parser = new BashParserService();

it.each([
  ['cargo build --release', ['cargo build']],
  ['make -j8', ['make']],
  ['/usr/bin/make -j8 test', ['make test']],
  ['npm run build -- --watch', ['npm run build']],
  ['pnpm --filter @example/web exec vitest run a.test.ts', ['pnpm exec vitest']],
  ['pytest tests/test_17.py -q', ['pytest']],
  ['curl -s https://example.com/17', ['curl']],
  ['python3 train.py --epochs 3', ['python3 train.py']],
  ['node --max-old-space-size=8192 scripts/build.mjs', ['node scripts/build.mjs']],
  ['perl tools/compile.pl r1-m7-s0 4 300', ['perl tools/compile.pl']],
  ['cd /repo && NODE_ENV=test pnpm test 2>&1 | tail -40', ['cd', 'pnpm test', 'tail']],
  ['for f in a b; do cargo test "$f"; done; (npx tsc -p .)', ['cargo test', 'npx tsc']],
  ["python3 - <<'EOF'\nprint(1)\nEOF", ['python3']],
])('of %j are %j', (command, kinds) => {
  expect(commandKinds(parser, command)).toEqual(kinds);
});
