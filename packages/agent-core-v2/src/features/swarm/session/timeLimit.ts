import type { IDisposable } from '#/_base/di/lifecycle';
import { setClampedTimeout } from '#/_base/utils/timer';

/** Calls back once the given time is over, not counting the time while it is paused. */
export class TimeLimit implements IDisposable {
  private leftMs: number;
  private countsSince: number | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(limitMs: number, private readonly onOver: () => void) {
    this.leftMs = limitMs;
    this.resume();
  }

  pause(): void {
    if (this.countsSince === undefined) return;
    clearTimeout(this.timer);
    this.leftMs -= performance.now() - this.countsSince;
    this.countsSince = undefined;
  }

  resume(): void {
    if (this.countsSince !== undefined) return;
    this.countsSince = performance.now();
    this.timer = setClampedTimeout(this.onOver, Math.max(0, this.leftMs));
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}
