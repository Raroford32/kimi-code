import { ResultExcerpt } from '#/tool/result-excerpt';
import { boundedResult, type ToolResultSpill } from '#/tool/result-limit';
import { describe, expect, it } from 'vitest';

function seeded(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

const PIECES = ['a', ' ', '\n', '\r', '\r\n', '漢', '🌏', '\uD83C', '\uDF0F', 'x'.repeat(30), 'y'.repeat(2_500)];
const LIMITS = [
  { maxChars: 40, maxLineChars: 20, maxRetainedChars: 100 },
  { maxChars: 300, maxLineChars: 20, maxRetainedChars: 1_000_000 },
  { maxChars: 3_000, maxLineChars: 60, maxRetainedChars: 6_000 },
  { maxChars: 3_000, maxLineChars: 2_000, maxRetainedChars: 1_000_000 },
];

describe('ResultExcerpt', () => {
  it.each([1, 2, 3, 4, 5, 6])('leads to the result of the whole text, however the text arrives (run %i)', async (seed) => {
    const below = seeded(seed);
    const text = (count: number): string => Array.from({ length: count }, () => PIECES[below(PIECES.length)]!).join('');
    let shortened = 0;
    for (let round = 0; round < 60; round += 1) {
      const limits = LIMITS[below(LIMITS.length)]!;
      const [whole, added] = [text(1 + below(90)), below(2) === 0 ? '' : text(below(6))];
      const excerpt = new ResultExcerpt(limits);
      for (let from = 0; from < whole.length;) {
        const to = from + below(below(2) === 0 ? 4 : 700);
        excerpt.write(whole.slice(from, to));
        from = to;
      }
      const long = whole.length > limits.maxChars;
      expect(long ? whole : excerpt.body).toBe(whole);
      if (!long) continue;
      shortened += 1;
      const result = async (body: string, spill: ToolResultSpill) => {
        const saved: string[] = [];
        const limited = await boundedResult(limits).limit(body, { call: { id: 'c', name: 'Bash' }, spill, preserve: async (value) => { saved.push(value); return '/saved.log'; } });
        return { limited, saved };
      };
      for (const spill of [{ suffix: 'failed' }, { outputPath: '/output.log', totalChars: whole.length }]) {
        expect(await result(excerpt.body + added, { ...spill, excerpt, readWhole: async () => whole })).toEqual(await result(whole + added, spill));
      }
    }
    expect(shortened).toBeGreaterThan(20);
  });

  it('is left out when something else took the place of the output', async () => {
    const excerpt = ResultExcerpt.of('x'.repeat(60_000), { maxChars: 50_000, maxLineChars: 2_000, maxRetainedChars: 10_000_000 });
    const context = { call: { id: 'c', name: 'Bash' }, spill: { excerpt }, preserve: async () => '/saved.log' };
    expect(await boundedResult().limit('rewritten by a hook', context)).toEqual({ body: 'rewritten by a hook', truncated: false });
  });
});
