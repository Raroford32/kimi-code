import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { IDisposable } from '#/_base/di/lifecycle';

/**
 * `slow`: the server reacts late. `filling`: the subagents that run will need the rest of its memory. Both mean that more
 * work at once would be too much. `full`: it runs out of memory, so it needs less work at once.
 */
export type HostPressure = 'none' | 'slow' | 'filling' | 'full';

export interface IHostPressureService {
  readonly _serviceBrand: undefined;

  /**
   * Calls the listener when the server gets close to a limit that would kill or freeze it, again for every later reading
   * that confirms it, and with `none` once that is over. The host is only read while someone watches. `countRunning`
   * tells how many subagents the one who watches runs at the moment.
   */
  watch(listener: (pressure: HostPressure) => void, countRunning: () => number): IDisposable;
}

export const IHostPressureService: ServiceIdentifier<IHostPressureService> =
  createDecorator<IHostPressureService>('hostPressureService');
