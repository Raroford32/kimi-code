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
  ['for f in a b; do cargo test "$f"; done; (npx tsc -p .)', ['cargo test', 'npx tsc']],
  ["python3 - <<'EOF'\nprint(1)\nEOF", ['python3']],
  ['git add -A && git commit -m "a && b"', ['git add', 'git commit']],
])('of %j are %j', (command, kinds) => {
  expect(commandKinds(parser, command)).toEqual({ kinds, small: false });
});

it.each([
  ['cd /repo && NODE_ENV=test pnpm test 2>&1 | tail -40', ['pnpm test']],
  ['mkdir -p out && cp a out/ && make && echo done', ['make']],
  ['if pnpm test; then echo ok; fi', ['pnpm test']],
])('of %j are %j, because the small programs beside them take nothing', (command, kinds) => {
  expect(commandKinds(parser, command)).toEqual({ kinds, small: false });
});

it.each([
  ['timeout -k 5 60s pnpm test', ['pnpm test']],
  ['env A=1 B=2 pnpm test', ['pnpm test']],
  ['A=1 time make -j4', ['make']],
  ['nohup node a.mjs > a.log 2>&1 &', ['node a.mjs']],
  ['find . -name "*.ts" | xargs -P8 -n1 node a.mjs', ['node a.mjs']],
  ['bash -lc "cd /repo && pnpm test"', ['pnpm test']],
  ["sh -c 'time make -j4'", ['make']],
])('of %j are %j, because it starts them in its place', (command, kinds) => {
  expect(commandKinds(parser, command)).toEqual({ kinds, small: false });
});

it.each([
  ['cd /repo && ls -la', ['cd', 'ls']],
  ['grep -rn TODO src | head -5', ['grep', 'head']],
  ['sed -i s/a/b/ Makefile', ['sed']],
  ['mkdir -p a/b', ['mkdir']],
])('of %j are %j, and it is small', (command, kinds) => {
  expect(commandKinds(parser, command)).toEqual({ kinds, small: true });
});

it.each(['"$BUILD"', 'bash -c "$SCRIPT"', 'A=1'])('of %j are unknown, so it does not count as small', (command) => {
  expect(commandKinds(parser, command).small).toBe(false);
});
