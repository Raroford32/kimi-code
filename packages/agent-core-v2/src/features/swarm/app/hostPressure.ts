import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { IDisposable } from '#/_base/di/lifecycle';

export interface IHostPressureService {
  readonly _serviceBrand: undefined;

  /**
   * Calls the listener with `true` when the server gets close to a limit that would kill or freeze it and again for
   * every later reading that confirms it, and with `false` once that is over. The host is only read while someone watches.
   */
  watch(listener: (high: boolean) => void): IDisposable;
}

export const IHostPressureService: ServiceIdentifier<IHostPressureService> =
  createDecorator<IHostPressureService>('hostPressureService');
