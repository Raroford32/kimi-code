import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { SessionLockLease } from '#/persistence/interface/sessionLock';

export interface ISessionRunGate {
  readonly _serviceBrand: undefined;

  /** Each entry checks that no other process changed the session. For a subagent that means its own journal and the main one, otherwise every loaded one. */
  begin(agentId?: string): void;
  acquire(agentId?: string): SessionLockLease;
  tryAcquire(agentId?: string): SessionLockLease | undefined;
  inFlightCount(): number;
}

export const ISessionRunGate: ServiceIdentifier<ISessionRunGate> =
  createDecorator<ISessionRunGate>('sessionRunGate');
