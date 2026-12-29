import {
  BTW_AGENT_LABEL,
  Error2,
  ErrorCodes,
  IAgentLifecycleService,
  IEventBus,
  ISessionManager,
  ISessionStateService,
  MAIN_AGENT_ID,
  agentContextOf,
  getOrRestoreAgent,
  resumeSessionById,
  sessionMetadataDataKey,
  type AgentContext,
  type IAgentScopeHandle,
  type IDisposable,
  type ISessionScopeHandle,
  type Scope,
} from '@moonshot-ai/agent-core-v2';

import type { ConversationTurn } from '../../protocol/conversation';
import { ensureMainAgent } from '../../transport/mainAgent';
import { ConversationFeed } from './conversationFeed';
import type { ConversationFork } from './conversationFold';
import { LiveStep } from './liveStep';

const UNUSED_FEED_MS = 60_000;

export interface ConversationFeedCreated {
  readonly sessionId: string;
  readonly agentId: string;
}

interface AgentConversation {
  readonly context: AgentContext;
  readonly handle: IAgentScopeHandle;
  readonly step: LiveStep;
  feed?: ConversationFeed;
  release?: ReturnType<typeof setTimeout>;
}

interface SessionConversations {
  readonly session: ISessionScopeHandle;
  readonly agents: Map<string, AgentConversation>;
  readonly watches: IDisposable[];
}

export class ConversationService implements IDisposable {
  private readonly sessions = new Map<string, SessionConversations>();
  private readonly listeners = new Set<(created: ConversationFeedCreated) => void>();
  private readonly creations: IDisposable | undefined;

  constructor(private readonly core: Scope) {
    const manager = core.accessor.get(ISessionManager);
    this.creations = manager.onWillCreateSession?.((event) => {
      let created: ISessionScopeHandle | undefined;
      event.onDidCreateScope((session) => {
        created = session;
        this.watch(event.sessionId, session);
      });
      event.onSessionDispose(() => {
        if (created !== undefined) this.drop(event.sessionId, created);
      });
    });
    for (const session of manager.list()) this.watch(session.id, session);
  }

  async feed(sessionId: string, agentId: string): Promise<ConversationFeed> {
    const session = await resumeSessionById(this.core.accessor, sessionId);
    if (session === undefined) {
      throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session not found: ${sessionId}`);
    }
    const agents = session.accessor.get(IAgentLifecycleService);
    for (;;) {
      const handle = agentId === MAIN_AGENT_ID
        ? await ensureMainAgent(session)
        : await getOrRestoreAgent(session, agentId);
      if (handle === undefined) {
        throw new Error2(ErrorCodes.AGENT_NOT_FOUND, `agent not found: ${agentId}`);
      }
      try {
        return await this.attached(sessionId, session, handle);
      } catch (error) {
        const sessionGoesOn = agents.handleOf(MAIN_AGENT_ID) !== undefined;
        if (!sessionGoesOn || agents.handleOf(agentId) === handle) throw error;
      }
    }
  }

  async mainTurns(sessionId: string): Promise<readonly ConversationTurn[] | undefined> {
    const session = await resumeSessionById(this.core.accessor, sessionId);
    if (session === undefined) return undefined;
    const handle = await getOrRestoreAgent(session, MAIN_AGENT_ID);
    if (handle === undefined) return undefined;
    return (await this.attached(sessionId, session, handle)).turns();
  }

  onDidCreateFeed(listener: (created: ConversationFeedCreated) => void): IDisposable {
    this.listeners.add(listener);
    return { dispose: () => { this.listeners.delete(listener); } };
  }

  dispose(): void {
    this.creations?.dispose();
    for (const [sessionId, entry] of this.sessions) this.drop(sessionId, entry.session);
    this.listeners.clear();
  }

  private watch(sessionId: string, session: ISessionScopeHandle): SessionConversations {
    const existing = this.sessions.get(sessionId);
    if (existing?.session === session) return existing;
    if (existing !== undefined) this.drop(sessionId, existing.session);
    const agents = session.accessor.get(IAgentLifecycleService);
    const entry: SessionConversations = { session, agents: new Map(), watches: [] };
    this.sessions.set(sessionId, entry);
    entry.watches.push(
      agents.onDidCreateScope(({ handle }) => {
        this.track(sessionId, entry, handle);
      }),
      agents.onDidClose((agent) => {
        const closed = entry.agents.get(agent.agentId);
        if (closed?.context !== agent) return;
        entry.agents.delete(agent.agentId);
        closeConversation(closed);
      }),
    );
    for (const agent of agents.list()) {
      const handle = agents.handleOf(agent.agentId);
      if (handle !== undefined) this.track(sessionId, entry, handle);
    }
    return entry;
  }

  private track(sessionId: string, entry: SessionConversations, handle: IAgentScopeHandle): AgentConversation {
    const context = agentContextOf(handle);
    const previous = entry.agents.get(handle.id);
    if (previous?.context === context) return previous;
    if (previous !== undefined) closeConversation(previous);
    const agent: AgentConversation = { context, handle, step: new LiveStep(handle.accessor.get(IEventBus)) };
    entry.agents.set(handle.id, agent);
    if (handle.id === MAIN_AGENT_ID) this.attach(sessionId, entry, agent);
    else this.announce(sessionId, handle.id);
    return agent;
  }

  private async attached(sessionId: string, session: ISessionScopeHandle, handle: IAgentScopeHandle): Promise<ConversationFeed> {
    const entry = this.watch(sessionId, session);
    const agent = this.track(sessionId, entry, handle);
    const feed = await this.attach(sessionId, entry, agent).ready;
    this.releaseWhenUnused(agent);
    return feed;
  }

  private attach(sessionId: string, entry: SessionConversations, agent: AgentConversation): ConversationFeed {
    if (agent.feed !== undefined) return agent.feed;
    const feed = new ConversationFeed(agent.handle, {
      fork: forkOf(entry.session, agent.handle.id),
      step: agent.step,
      onUnwatched: () => { this.releaseWhenUnused(agent); },
    });
    agent.feed = feed;
    feed.ready.catch(() => {
      if (agent.feed === feed) agent.feed = undefined;
    });
    this.announce(sessionId, agent.handle.id);
    return feed;
  }

  private releaseWhenUnused(agent: AgentConversation): void {
    if (agent.handle.id === MAIN_AGENT_ID || agent.feed === undefined) return;
    clearTimeout(agent.release);
    agent.release = setTimeout(() => {
      if (agent.feed?.watched !== false) return;
      agent.feed.dispose();
      agent.feed = undefined;
    }, UNUSED_FEED_MS);
    agent.release.unref?.();
  }

  private announce(sessionId: string, agentId: string): void {
    for (const listener of this.listeners) listener({ sessionId, agentId });
  }

  private drop(sessionId: string, session: ISessionScopeHandle): void {
    const entry = this.sessions.get(sessionId);
    if (entry?.session !== session) return;
    this.sessions.delete(sessionId);
    for (const watch of entry.watches) watch.dispose();
    for (const agent of entry.agents.values()) closeConversation(agent);
  }
}

function closeConversation({ step, feed, release }: AgentConversation): void {
  clearTimeout(release);
  step.dispose();
  feed?.dispose();
}

function forkOf(session: ISessionScopeHandle, agentId: string): ConversationFork | undefined {
  const states = session.accessor.get(ISessionStateService);
  const agent = states.has(sessionMetadataDataKey) ? states.get(sessionMetadataDataKey)?.agents?.[agentId] : undefined;
  if (agent?.forkedFrom === undefined) return undefined;
  return { forkedFrom: agent.forkedFrom, source: agent.labels?.[BTW_AGENT_LABEL] === 'true' ? 'btw' : 'fork' };
}
