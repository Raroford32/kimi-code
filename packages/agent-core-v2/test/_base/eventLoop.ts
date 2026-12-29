import { createControlledPromise } from '@antfu/utils';

/** By how much `count` grows in each turn of the event loop, until it reaches `total`. */
export async function growthPerTurn(count: () => number, total: number): Promise<number[]> {
  const growth: number[] = [];
  const reached = createControlledPromise<void>();
  const look = (before: number): void => {
    setImmediate(() => {
      const now = count();
      growth.push(now - before);
      if (now < total) look(now);
      else reached.resolve();
    });
  };
  look(count());
  await reached;
  return growth;
}
