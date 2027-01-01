import { readFileSync } from 'node:fs';

import { IHostClock } from '#/os/interface/hostClock';

export const CLOCK_FILE_ENV = 'KIMI_CODE_CLOCK_FILE';

const TIME_ZONE_HOLDS_MS = 60_000;

export class HostClockService implements IHostClock {
  declare readonly _serviceBrand: undefined;

  private known: { readonly env: string | undefined; readonly timeZone: string; readonly readAt: number } | undefined;

  now(): Date {
    const file = process.env[CLOCK_FILE_ENV];
    if (file === undefined || file === '') return new Date();
    const text = readFileSync(file, 'utf8').trim();
    const time = Date.parse(text);
    if (Number.isNaN(time)) throw new Error(`${CLOCK_FILE_ENV} points at ${file}, which does not hold an ISO-8601 time: ${JSON.stringify(text)}`);
    return new Date(time);
  }

  // Every step of every agent asks for it, and the answer takes about a tenth of a millisecond.
  timeZone(): string {
    const env = process.env['TZ'];
    const now = performance.now();
    if (this.known === undefined || this.known.env !== env || now - this.known.readAt >= TIME_ZONE_HOLDS_MS) {
      this.known = { env, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', readAt: now };
    }
    return this.known.timeZone;
  }
}
