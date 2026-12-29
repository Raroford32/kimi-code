import { describe, expect, it } from 'vitest';

import { LiveOutputs } from '../../src/services/conversation/liveOutput';

const bytesOf = (text: string): number => Buffer.byteLength(text);

function printer(outputs: LiveOutputs, toolCallId: string) {
  let printed = '';
  return {
    print(text: string) {
      const change = outputs.append(toolCallId, bytesOf(printed), text);
      printed += text;
      return change;
    },
    get printed(): string {
      return printed;
    },
  };
}

describe('live output of running calls', () => {
  it('never holds more than twice its budget and always holds the newest whole characters', () => {
    const outputs = new LiveOutputs(64);
    const noisy = printer(outputs, 'noisy');
    const pieces = ['a', 'é', '漢字', '🌏', 'line\n', '🏽👍'];
    for (let index = 0; index < 500; index += 1) {
      const piece = pieces[index % pieces.length]!;
      expect(noisy.print(piece)).toEqual({ kind: 'added', text: piece });
      const held = outputs.read('noisy')!;
      expect(bytesOf(held.output!)).toBeLessThanOrEqual(128);
      expect(noisy.printed.endsWith(held.output!)).toBe(true);
      expect(held.output).not.toContain('\uFFFD');
      expect((held.output_omitted_bytes ?? 0) + bytesOf(held.output!)).toBe(bytesOf(noisy.printed));
    }

    outputs.fit();
    expect(bytesOf(outputs.read('noisy')!.output!)).toBeLessThanOrEqual(64);
  });

  it('keeps short outputs whole and cuts only the calls that print more than their share', () => {
    const outputs = new LiveOutputs(90);
    const short = printer(outputs, 'short');
    const calls = ['one', 'two'].map((id) => printer(outputs, id));
    short.print('ten bytes.');
    for (let index = 0; index < 100; index += 1) for (const call of calls) call.print('0123456789');

    outputs.fit();
    expect(outputs.read('short')).toEqual({ output: 'ten bytes.' });
    expect(['one', 'two'].map((id) => bytesOf(outputs.read(id)!.output!))).toEqual([40, 40]);

    outputs.delete('one');
    outputs.delete('two');
    const next = printer(outputs, 'next');
    next.print('x'.repeat(80));
    outputs.fit();
    expect(outputs.read('next')).toEqual({ output: 'x'.repeat(80) });
  });

  it('ignores output it already has and starts over after a gap', () => {
    const outputs = new LiveOutputs(64);
    expect(outputs.append('call', 0, '🌏')).toEqual({ kind: 'added', text: '🌏' });
    expect(outputs.append('call', 0, '🌏 again')).toBeUndefined();
    expect(outputs.append('call', 4, '')).toBeUndefined();
    expect(outputs.append('call', 10, 'later')).toEqual({ kind: 'replaced' });
    expect(outputs.read('call')).toEqual({ output: 'later', output_omitted_bytes: 10 });
    expect(outputs.append('call', 15, '!')).toEqual({ kind: 'added', text: '!' });
  });

  it('continues from output that was loaded ahead of the updates that report it', () => {
    const file = Buffer.from('first 漢字 second 🌏 third');
    const cut = file.indexOf('漢') + 1;
    const end = file.indexOf('🌏') + 2;
    const outputs = new LiveOutputs(1024);
    outputs.load('call', cut, file.subarray(cut, end));
    expect(outputs.read('call')).toEqual({ output: '字 second ', output_omitted_bytes: bytesOf('first 漢') });

    const reported = 'first 漢字 sec';
    expect(outputs.append('call', 0, reported)).toBeUndefined();
    expect(outputs.append('call', bytesOf(reported), 'ond 🌏')).toEqual({ kind: 'added', text: '🌏' });
    expect(outputs.append('call', bytesOf(`${reported}ond 🌏`), ' third')).toEqual({ kind: 'added', text: ' third' });
    expect(outputs.read('call')).toEqual({ output: '字 second 🌏 third', output_omitted_bytes: bytesOf('first 漢') });
  });

  it('puts loaded output in front of the updates that arrived while it was read', () => {
    const outputs = new LiveOutputs(1024);
    outputs.append('call', 6, 'second ');
    outputs.append('call', 13, 'third');
    outputs.load('call', 0, Buffer.from('first second th'));
    expect(outputs.read('call')).toEqual({ output: 'first second third' });

    outputs.append('late', 20, 'much later');
    outputs.load('late', 0, Buffer.from('early'));
    expect(outputs.read('late')).toEqual({ output: 'much later', output_omitted_bytes: 20 });
  });
});
