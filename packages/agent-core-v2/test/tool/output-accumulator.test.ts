import { describe, expect, it } from 'vitest';

import { defaultToolResultLimiter } from '#/agent/toolExecutor/toolResultLimit';
import { ToolOutputAccumulator, type ToolOutputAccumulatorResult, type ToolOutputLog } from '#/tool/output-accumulator';

describe('ToolOutputAccumulator', () => {
  it('concatenates writes and tracks counters', () => {
    const builder = new ToolOutputAccumulator();

    builder.write('Hello');
    builder.write(' world');

    const result = builder.ok();
    expect(result.output).toBe('Hello world');
    expect(result.isError).toBe(false);
    expect(builder.nChars).toBe(11);
    expect(builder.totalChars).toBe(11);
    expect(result.spill).toBeUndefined();
  });

  it('uses the message as output when there is no output', () => {
    const builder = new ToolOutputAccumulator();

    const result = builder.ok('Operation completed');

    expect(result.output).toBe('Operation completed.');
  });

  it('appends a trailing period to an unpunctuated message', () => {
    const builder = new ToolOutputAccumulator();

    expect(builder.ok('Done').output).toBe('Done.');
    expect(builder.ok('Done.').output).toBe('Done.');
  });

  it('keeps normal success messages out of non-empty output', () => {
    const builder = new ToolOutputAccumulator();

    builder.write('ok\n');
    const result = builder.ok('Command executed successfully.');

    expect(result.output).toBe('ok\n');
  });

  it('carries the completion message in spill metadata for oversized output', () => {
    const builder = new ToolOutputAccumulator();

    builder.write('x'.repeat(50_001));
    const result = builder.ok('Command executed successfully.');

    expect(result.output).toBe('x'.repeat(50_001));
    expect(result.spill).toEqual({ suffix: 'Command executed successfully.' });
  });

  it('appends the error message after accumulated output', () => {
    const builder = new ToolOutputAccumulator();

    builder.write('Some output');
    const result = builder.error('Something went wrong');

    expect(result.output).toBe('Some output\nSomething went wrong');
    expect(result.isError).toBe(true);
  });

  it('does not insert a blank line when output ends with a newline', () => {
    const builder = new ToolOutputAccumulator();

    builder.write('out\n');
    const result = builder.error('Failed');

    expect(result.output).toBe('out\nFailed');
  });

  it('uses the error message as output when there is no output', () => {
    const builder = new ToolOutputAccumulator();

    expect(builder.error('Failed').output).toBe('Failed');
  });

  it('passes brief through on ok and error', () => {
    const okBuilder = new ToolOutputAccumulator();
    expect(okBuilder.ok('', { brief: 'b' }).brief).toBe('b');
    const errorBuilder = new ToolOutputAccumulator();
    expect(errorBuilder.error('e', { brief: 'b' }).brief).toBe('b');
  });

  it('caps retained output at 10MB and reports the true total via spill', () => {
    const builder = new ToolOutputAccumulator();

    builder.write('x'.repeat(10_000_000));
    builder.write('y'.repeat(5));

    const result = builder.ok();
    expect(result.output).toBe('x'.repeat(10_000_000));
    expect(builder.nChars).toBe(10_000_000);
    expect(builder.totalChars).toBe(10_000_005);
    expect(result.spill).toEqual({ totalChars: 10_000_005 });
  });

  it('attaches spill on error results as well when retention was capped', () => {
    const builder = new ToolOutputAccumulator();

    builder.write('x'.repeat(10_000_001));
    const result = builder.error('Command failed');

    expect(result.spill).toEqual({ totalChars: 10_000_001, suffix: 'Command failed' });
    expect(result.output).toContain('Command failed');
  });

  it('keeps the error message out of spill while everything fits in retention', () => {
    const builder = new ToolOutputAccumulator();

    builder.write('short');
    const result = builder.error('Command failed');

    expect(result.spill).toBeUndefined();
  });

  it('does not attach spill while everything fits in retention', () => {
    const builder = new ToolOutputAccumulator();

    builder.write('short');

    expect(builder.ok().spill).toBeUndefined();
  });

  it('caps retained output on a code point boundary', () => {
    const builder = new ToolOutputAccumulator();

    builder.write(`${'x'.repeat(9_999_999)}\u{1F600}tail`);

    const result = builder.ok();
    expect(result.output).toBe('x'.repeat(9_999_999));
    expect(builder.nChars).toBe(9_999_999);
    expect(builder.totalChars).toBe(10_000_005);
    expect(result.spill).toEqual({ totalChars: 10_000_005 });
  });

  it('drops all writes after a cut leaves the head mid-pair', () => {
    const builder = new ToolOutputAccumulator();

    builder.write('x'.repeat(9_999_999));
    builder.write(`\u{1F600}${'y'.repeat(10)}`);
    builder.write('z');

    const result = builder.ok();
    expect(result.output).toBe('x'.repeat(9_999_999));
    expect(builder.nChars).toBe(9_999_999);
    expect(builder.totalChars).toBe(10_000_012);
    expect(result.spill).toEqual({ totalChars: 10_000_012 });
  });

  it('keeps a complete pair that fills retention exactly', () => {
    const builder = new ToolOutputAccumulator();

    builder.write('x'.repeat(9_999_998));
    builder.write('\u{1F600}');
    builder.write('z');

    const result = builder.ok();
    expect(result.output).toBe(`${'x'.repeat(9_999_998)}\u{1F600}`);
    expect(builder.nChars).toBe(10_000_000);
    expect(builder.totalChars).toBe(10_000_001);
    expect(result.spill).toEqual({ totalChars: 10_000_001 });
  });

  it('treats an empty write as a no-op', () => {
    const builder = new ToolOutputAccumulator();

    builder.write('');

    expect(builder.nChars).toBe(0);
    expect(builder.totalChars).toBe(0);
  });
});

describe('ToolOutputAccumulator of a command with a log', () => {
  function log(options: { readonly direct?: boolean } = {}) {
    const state = { text: '', pending: '', broken: false, checks: 0 };
    let lastCheck: Promise<void> = Promise.resolve();
    const save = async (): Promise<void> => {
      state.checks += 1;
      await Promise.resolve();
      if (state.broken) throw new Error('disk full');
      state.text += state.pending;
      state.pending = '';
    };
    const source: ToolOutputLog = {
      read: async (chars) => state.text.slice(0, chars),
      saved: options.direct === true ? undefined : () => (lastCheck = save()),
    };
    const settled = async (): Promise<void> => {
      for (let seen: Promise<void> | undefined; seen !== lastCheck;) {
        seen = lastCheck;
        await seen.catch(() => {});
      }
    };
    const write = (builder: ToolOutputAccumulator, text: string): void => {
      if (options.direct === true) state.text += text;
      else state.pending += text;
      builder.write(text);
    };
    return { state, source, write, settled };
  }

  function heldChars(value: unknown): number {
    if (typeof value === 'string') return value.length;
    if (typeof value !== 'object' || value === null) return 0;
    return Object.values(value).reduce<number>((sum, field) => sum + heldChars(field), 0);
  }

  async function delivered(result: ToolOutputAccumulatorResult, spill: object) {
    let saved: string | undefined;
    const limited = await defaultToolResultLimiter.limit(result.output, {
      call: { id: 'call_1', name: 'Bash' },
      spill: { ...result.spill, ...spill },
      preserve: async (text) => { saved = text; return '/saved.log'; },
    });
    return { ...limited, saved };
  }

  it.each([true, false])('holds the same little text however much the command prints (it writes the log itself: %s)', async (direct) => {
    const { source, write, settled } = log({ direct });
    const builder = new ToolOutputAccumulator(source);
    const chunk = `${'x'.repeat(99)}\n`.repeat(640);
    for (let part = 0; part < 128; part += 1) {
      write(builder, chunk);
      await settled();
    }
    expect(builder.nChars).toBe(chunk.length * 128);
    expect(heldChars(builder)).toBeLessThan(120_000);
    const result = builder.ok('Command executed successfully.');
    expect(heldChars(result)).toBeLessThan(160_000);
    expect(await result.spill?.readWhole?.()).toBe(chunk.repeat(128));
  });

  const long = `${'漢字 row 🌏 '.repeat(9)}\n`;
  it.each([
    ['nothing', ''],
    ['exactly what fits a result', 'x'.repeat(50_000)],
    ['one character more', 'x'.repeat(50_001)],
    ['a character pair at the limit', `${'x'.repeat(49_999)}🌏tail`],
    ['many lines', long.repeat(3_000)],
    ['lines that are too long', `head\n${'y'.repeat(90_000)}\r\n${'z'.repeat(3_000)}\nlast`],
    ['lines that end in every way', `${'a\r'.repeat(20_000)}${'b\r\n'.repeat(20_000)}c`],
    ['more than is retained', `${long.repeat(140_000)}end`],
  ])('leads to the same result as keeping everything: %s', async (_what, text) => {
    for (const finish of [
      (builder: ToolOutputAccumulator) => builder.ok('Command executed successfully.'),
      (builder: ToolOutputAccumulator) => builder.error('Command failed with exit code: 1.'),
      (builder: ToolOutputAccumulator) => builder.error(''),
    ]) {
      for (const direct of [true, false]) {
        const [whole, { source, write, settled }] = [new ToolOutputAccumulator(), log({ direct })];
        const builder = new ToolOutputAccumulator(source);
        whole.write(text);
        for (let from = 0; from < text.length; from += 65_521) write(builder, text.slice(from, from + 65_521));
        await settled();
        expect([builder.nChars, builder.totalChars]).toEqual([whole.nChars, whole.totalChars]);
        const [expected, actual] = [finish(whole), finish(builder)];
        for (const spill of [{}, { outputPath: '/tasks/output.log', totalChars: text.length }]) {
          expect(await delivered(actual, spill)).toEqual(await delivered(expected, spill));
        }
      }
    }
  });

  it('keeps what the log does not have yet, and everything from the moment the log fails', async () => {
    const { state, source, write, settled } = log();
    const builder = new ToolOutputAccumulator(source);
    const [first, second, third] = ['a', 'b', 'c'].map((character) => character.repeat(60_000));
    write(builder, first!);
    await settled();
    expect(state.text).toBe(first);
    state.broken = true;
    write(builder, second!);
    await settled();
    write(builder, third!);
    await settled();
    expect(state.checks).toBe(2);
    const result = builder.error('stopped');
    builder.write('printed after the result was taken');
    expect(await result.spill?.readWhole?.()).toBe(`${first}${second}${third}\nstopped`);
  });

  it('offers no copy when the log lost what it had', async () => {
    const { state, source, write } = log({ direct: true });
    const builder = new ToolOutputAccumulator(source);
    write(builder, 'x'.repeat(60_000));
    state.text = 'only this is left';
    expect(await builder.ok().spill?.readWhole?.()).toBeUndefined();
  });
});
