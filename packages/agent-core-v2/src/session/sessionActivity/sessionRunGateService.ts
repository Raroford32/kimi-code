import { Disposable, toDisposable } from '#/_base/di/lifecycle';
import { Error2 } from '#/_base/errors/errors';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { ISessionAdmission } from '#/app/sessionAdmission/sessionAdmission';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { ISessionLockService, type SessionLockLease } from '#/persistence/interface/sessionLock';
import { IAgentLifecycleService, MAIN_AGENT_ID } from '#/session/agentLifecycle/agentLifecycle';
import { SessionErrors } from '#/session/errors';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { IWireService } from '#/wire/wire';

import { ISessionActivityView } from './sessionActivity';
import { ISessionRunGate } from './sessionRunGate';

const SESSION_LOCK_RELEASE_DELAY_MS = 3000;

export class SessionRunGateService extends Disposable implements ISessionRunGate {
  declare readonly _serviceBrand: undefined;

  private timer: ReturnType<typeof setTimeout> | undefined;
  private releasing = false;
  private openedReadOnly = false;
  private inFlightLeases = 0;

  constructor(
    @ISessionContext private readonly ctx: ISessionContext,
    @ISessionLockService private readonly sessionLocks: ISessionLockService,
    @IAppendLogStore private readonly appendLogStore: IAppendLogStore,
    @IAgentLifecycleService private readonly agents: IAgentLifecycleService,
    @ISessionActivityView private readonly activity: ISessionActivityView,
    @ISessionAdmission private readonly admission: ISessionAdmission,
  ) {
    super();
    this._register(this.activity.onDidChange(() => this.schedule()));
    this._register(
      this.sessionLocks.onDidHold((event) => {
        if (event.sessionId === this.ctx.sessionId) this.schedule();
      }),
    );
    this._register(
      toDisposable(() => {
        this.cancelTimer();
        this.sessionLocks.release(this.ctx.sessionId);
      }),
    );
  }

  begin(agentId?: string): void {
    this.admission.assertAdmits(this.ctx.sessionId);
    this.hold(agentId);
  }

  private hold(agentId: string | undefined): void {
    this.sessionLocks.hold(this.ctx.sessionId);
    this.checkWritable(agentId);
  }

  private isReadOnly(agentId: string | undefined): boolean {
    return this.openedReadOnly || this.liveWires(agentId).some((wire) => wire.readOnly === true);
  }

  private checkWritable(agentId: string | undefined): void {
    const sessionId = this.ctx.sessionId;
    const stale = this.isReadOnly(agentId) || this.liveWires(agentId).some((wire) => wire.externallyModified());
    if (!stale) return;
    this.sessionLocks.release(sessionId);
    throw new Error2(
      SessionErrors.codes.SESSION_STALE,
      `Session "${sessionId}" was updated by another client; reload it before continuing`,
      { details: { sessionId } },
    );
  }

  acquire(agentId?: string): SessionLockLease {
    this.admission.assertLockLeaseAdmitted(this.ctx.sessionId);
    this.hold(agentId);
    return this.trackLease(this.sessionLocks.lease(this.ctx.sessionId));
  }

  tryAcquire(agentId?: string): SessionLockLease | undefined {
    if (this.admission.isLockLeaseSuspended(this.ctx.sessionId)) return undefined;
    if (this.isReadOnly(agentId) || !this.sessionLocks.tryHold(this.ctx.sessionId)) {
      this.openedReadOnly = true;
      return undefined;
    }
    this.checkWritable(agentId);
    return this.trackLease(this.sessionLocks.lease(this.ctx.sessionId));
  }

  inFlightCount(): number {
    return this.inFlightLeases;
  }

  private trackLease(lease: SessionLockLease): SessionLockLease {
    this.inFlightLeases += 1;
    let released = false;
    return {
      sessionId: lease.sessionId,
      release: () => {
        if (released) return;
        released = true;
        this.inFlightLeases = Math.max(0, this.inFlightLeases - 1);
        lease.release();
      },
    };
  }

  private schedule(): void {
    this.cancelTimer();
    if (this.activity.state().busy) return;
    if (!this.sessionLocks.held(this.ctx.sessionId)) return;
    this.timer = setTimeout(() => {
      void this.releaseWhenIdle();
    }, SESSION_LOCK_RELEASE_DELAY_MS);
  }

  private async releaseWhenIdle(): Promise<void> {
    if (this.releasing) return;
    this.releasing = true;
    try {
      if (this.activity.state().busy) return;
      try {
        await Promise.all(this.liveWires().map((wire) => wire.flush()));
        await this.appendLogStore.flush();
      } catch (error) {
        onUnexpectedError(error);
        return;
      }
      if (this.activity.state().busy) return;
      this.sessionLocks.release(this.ctx.sessionId);
    } finally {
      this.releasing = false;
      if (!this.activity.state().busy && this.sessionLocks.held(this.ctx.sessionId)) {
        this.schedule();
      }
    }
  }

  // Reading the state of every journal on disk for each subagent that starts would block the server in proportion to all loaded agents.
  private liveWires(agentId?: string): IWireService[] {
    const agentIds = agentId === undefined || agentId === MAIN_AGENT_ID
      ? this.agents.list().map((agent) => agent.agentId)
      : [MAIN_AGENT_ID, agentId];
    return agentIds.flatMap((id) => {
      const wire = this.agents.handleOf(id)?.accessor.get(IWireService);
      return wire === undefined ? [] : [wire];
    });
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
