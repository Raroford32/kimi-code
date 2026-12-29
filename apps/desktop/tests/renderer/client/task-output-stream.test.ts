import { effectScope, watchEffect, type EffectScope } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KimiEventConnection } from '../../../src/renderer/core/api';
import { useTaskOutputStream } from '../../../src/renderer/client/client/useTaskOutputStream';

const scopes: EffectScope[] = [];

afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop();
  vi.useRealTimers();
});

describe('useTaskOutputStream', () => {
  function setup() {
    const connection = { watchTaskOutput: vi.fn(), unwatchTaskOutput: vi.fn() };
    const stream = useTaskOutputStream({ connection: () => connection as unknown as KimiEventConnection });
    return { connection, stream };
  }

  it('buffers output only for watched tasks and forgets it on unwatch', () => {
    const { connection, stream } = setup();
    stream.receive('sess_1', 'main', 'task-1', 0, 'early');
    expect(stream.outputOf('sess_1', 'main', 'task-1')).toBeUndefined();

    stream.watch('sess_1', 'main', 'task-1');
    stream.watch('sess_1', 'main', 'task-1');
    expect(connection.watchTaskOutput).toHaveBeenCalledExactlyOnceWith('sess_1', 'main', 'task-1');
    expect(stream.outputOf('sess_1', 'main', 'task-1')).toEqual({ status: 'loading' });
    stream.receive('sess_1', 'main', 'task-1', 0, 'a');
    stream.receive('sess_1', 'main', 'task-1', 1, 'b');
    stream.receive('sess_1', 'agent-1', 'task-1', 0, 'other agent');
    expect(stream.outputOf('sess_1', 'main', 'task-1')).toEqual({ status: 'ready', text: 'ab' });
    expect(stream.outputOf('sess_1', 'agent-1', 'task-1')).toBeUndefined();

    stream.unwatch('sess_1', 'main', 'task-1');
    stream.unwatch('sess_1', 'main', 'task-1');
    expect(connection.unwatchTaskOutput).toHaveBeenCalledExactlyOnceWith('sess_1', 'main', 'task-1');
    expect(stream.outputOf('sess_1', 'main', 'task-1')).toBeUndefined();
  });

  it('replaces the buffer when a chunk does not continue it', () => {
    const { stream } = setup();
    stream.watch('sess_1', 'main', 'task-1');
    stream.receive('sess_1', 'main', 'task-1', 0, 'before reconnect');
    stream.receive('sess_1', 'main', 'task-1', 4096, 'tail');
    expect(stream.outputOf('sess_1', 'main', 'task-1')).toEqual({ status: 'ready', text: 'tail' });
  });

  it('marks a failed watch until the task is watched again', () => {
    const { connection, stream } = setup();
    stream.fail('sess_1', 'main', 'task-1');
    expect(stream.outputOf('sess_1', 'main', 'task-1')).toBeUndefined();

    stream.watch('sess_1', 'main', 'task-1');
    stream.fail('sess_1', 'main', 'task-1');
    expect(stream.outputOf('sess_1', 'main', 'task-1')).toEqual({ status: 'failed' });

    stream.unwatch('sess_1', 'main', 'task-1');
    stream.watch('sess_1', 'main', 'task-1');
    expect(connection.watchTaskOutput).toHaveBeenCalledTimes(2);
    expect(stream.outputOf('sess_1', 'main', 'task-1')).toEqual({ status: 'loading' });
  });

  it('notifies readers once per frame however many chunks arrive', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => setTimeout(callback, 16));
    const { stream } = setup();
    stream.watch('sess_1', 'main', 'task-1');
    const seen: Array<string | undefined> = [];
    const scope = effectScope();
    scopes.push(scope);
    scope.run(() =>
      watchEffect(() => {
        const output = stream.outputOf('sess_1', 'main', 'task-1');
        seen.push(output?.status === 'ready' ? output.text : output?.status);
      }),
    );

    stream.receive('sess_1', 'main', 'task-1', 0, 'a');
    stream.receive('sess_1', 'main', 'task-1', 1, 'b');
    stream.receive('sess_1', 'main', 'task-1', 2, 'c');
    expect(seen).toEqual(['loading']);

    await vi.advanceTimersByTimeAsync(16);
    expect(seen).toEqual(['loading', 'abc']);
  });
});
