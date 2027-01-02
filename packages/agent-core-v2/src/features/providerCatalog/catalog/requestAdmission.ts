import type { LlmAdmission, LlmAdmissionTicket, LlmAdmissionWait } from '@moonshot-ai/core/llm/policy/admission';
import type { LlmRequest } from '@moonshot-ai/core/llm/request';
import type { LlmErrorMessage } from '@moonshot-ai/core/llm/response';

/** A refusal can have many reasons, and waiting for nothing would cost seconds. When so many requests in a row are refused, the provider is full. */
const REFUSALS_THAT_MEAN_FULL = 3;
const REMEMBERED_ATTEMPTS = 1_000;
/** Providers refuse at once, but the first token can take long. A request that is still open by then was taken. */
const TAKEN_AFTER_MS = 2_000;
const SHORTEST_PAUSE_MS = 1_000;
const LONGEST_PAUSE_MS = 15_000;
/** About as long as a request asks again by itself. */
const HOPELESS_AFTER_MS = 120_000;
/** A gateway such as nginx or Cloudflare answers with these as long as the server behind it is away, for example while it restarts. */
const SERVER_IS_AWAY_STATUSES = new Set([502, 521, 523, 530]);

interface Attempt {
  readonly number: number;
  readonly sentAt: number;
  /** Whether its place opens again soon after a refusal, which may have had another reason than too many requests. */
  readonly reopens: boolean;
  /** Whether it was sent to find out if the provider takes more, so that a refusal does not count against the request. */
  readonly explores: boolean;
  answered: boolean;
  takenTimer: ReturnType<typeof setTimeout> | undefined;
}

interface Waiting {
  readonly background: boolean;
  /** It is not the first request of its conversation. */
  readonly continues: boolean;
  readonly ticket: number;
  readonly since: number;
  readonly send: () => void;
  readonly endWait: (wait: LlmAdmissionWait) => void;
}

export interface RequestLine {
  /** How many requests the provider takes at once, as far as known. */
  readonly atOnce: number;
  readonly open: number;
  readonly waiting: number;
}

/**
 * Keeps as many requests open as the provider takes, and lets the others wait in line instead of asking again and again.
 *
 * The provider does not say how many that are. Once it refuses several requests in a row, it is the number of those that
 * are still open. From then on, a request is sent when another one has ended. From time to time a few more are sent to
 * find out whether the provider takes more by now: one at first, and twice as many whenever it took them all.
 */
export class RequestAdmission implements LlmAdmission {
  private readonly line: Waiting[] = [];
  private readonly open = new Set<Attempt>();
  private tickets = 0;
  private attempts = 0;
  private readonly refused = new Set<number>();
  private atOnce = Number.POSITIVE_INFINITY;
  private refusedAllSince: number | undefined;
  private everAnswered = false;
  private lastRefusal: LlmErrorMessage | undefined;
  private reopened = 0;
  /** The open requests beyond `atOnce`, as long as the provider may still refuse them. */
  private readonly tries = new Set<Attempt>();
  private triesLeft = 0;
  private triesTaken = 0;
  private triesRefused = 0;
  private nextTries = 1;
  private nextTriesAt = 0;
  private pauseMs = SHORTEST_PAUSE_MS;
  private wakeUp: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly onWait: (line: RequestLine) => void = () => {},
    /** How long a subagent waits while the provider takes nothing at all. Undefined when it waits until the provider is back. */
    private readonly patienceOfSubagents: () => number | undefined = () => undefined,
  ) {}

  admit(request: LlmRequest): LlmAdmissionTicket {
    const ticket = this.tickets++;
    const background = request.attributes?.background === true;
    const continues = request.content.messages.some(({ role }) => role === 'assistant');
    let attempt: Attempt | undefined;
    let since: number | undefined;
    let stopWaiting = (): void => {};
    return {
      enter: (signal) => {
        since ??= performance.now();
        if (this.lastRefusal !== undefined && this.isHopeless({ background, since })) return Promise.resolve({ type: 'pointless', refusal: this.lastRefusal });
        let endWait = (_wait: LlmAdmissionWait): void => {};
        const waiting: Waiting = {
          background,
          continues,
          ticket,
          since,
          send: () => {
            attempt = this.send();
            endWait({ type: 'over' });
          },
          endWait: (wait) => endWait(wait),
        };
        this.lineUp(waiting);
        this.letIn();
        if (attempt !== undefined) return undefined;
        this.onWait({ atOnce: this.atOnce, open: this.open.size, waiting: this.line.length });
        return new Promise((resolve) => {
          const aborted = (): void => stopWaiting();
          endWait = (wait) => {
            signal.removeEventListener('abort', aborted);
            resolve(wait);
          };
          stopWaiting = () => {
            this.leaveLine(waiting);
            endWait({ type: 'over' });
          };
          signal.addEventListener('abort', aborted, { once: true });
          if (signal.aborted) stopWaiting();
        });
      },
      answered: () => {
        if (attempt === undefined || attempt.answered) return;
        attempt.answered = true;
        this.everAnswered = true;
        this.refusedAllSince = undefined;
        this.take(attempt);
      },
      left: (error) => {
        stopWaiting();
        const again = attempt !== undefined && this.end(attempt, error);
        attempt = undefined;
        if (again) return 'line_up_again';
        since = undefined;
        return 'attempt_counts';
      },
    };
  }

  private lineUp(waiting: Waiting): void {
    let index = this.line.length;
    while (index > 0 && goesFirst(waiting, this.line[index - 1]!)) index -= 1;
    this.line.splice(index, 0, waiting);
  }

  private leaveLine(waiting: Waiting): void {
    const index = this.line.indexOf(waiting);
    if (index >= 0) this.line.splice(index, 1);
  }

  private letIn(): void {
    while (this.line.length > 0 && (this.open.size < this.atOnce || this.mayTry())) this.takeNext().send();
  }

  // Conversations that have begun go on first. So the first ones end early, and the provider still has them in its cache.
  // The last ones to begin do not wait for that. Otherwise too few would be left in the end to use all places.
  private takeNext(): Waiting {
    const toBegin = this.line.filter(({ continues }) => !continues).length;
    const next = this.line[0]!.background && toBegin > this.atOnce ? this.line.findIndex(({ continues }) => continues) : 0;
    return this.line.splice(Math.max(0, next), 1)[0]!;
  }

  private mayTry(): boolean {
    if (this.triesLeft > 0) return true;
    if (this.tries.size > 0) return false;
    const waitMs = this.nextTriesAt - performance.now();
    // As long as no request is open, there is nothing to wait for, and a person may be waiting for the answer.
    const urgent = this.open.size === 0 && !this.line[0]!.background;
    if (waitMs > 0 && !urgent) {
      clearTimeout(this.wakeUp);
      this.wakeUp = setTimeout(() => this.letIn(), Math.ceil(waitMs));
      return false;
    }
    this.triesLeft = this.nextTries;
    this.triesTaken = 0;
    this.triesRefused = 0;
    return true;
  }

  private send(): Attempt {
    const tried = this.open.size >= this.atOnce;
    const again = !tried && this.reopened > 0;
    const attempt: Attempt = {
      number: this.attempts++,
      sentAt: performance.now(),
      reopens: Number.isFinite(this.atOnce) && !again,
      explores: tried && performance.now() >= this.nextTriesAt,
      answered: false,
      takenTimer: undefined,
    };
    if (again) this.reopened -= 1;
    if (tried) {
      this.triesLeft -= 1;
      this.tries.add(attempt);
      attempt.takenTimer = setTimeout(() => this.take(attempt), TAKEN_AFTER_MS);
    }
    this.open.add(attempt);
    return attempt;
  }

  private take(attempt: Attempt): void {
    if (!this.endTry(attempt)) return;
    this.atOnce += 1;
    this.triesTaken += 1;
    this.planNextTries();
    this.letIn();
  }

  private end(attempt: Attempt, error: LlmErrorMessage | undefined): boolean {
    this.open.delete(attempt);
    const tried = this.endTry(attempt);
    const refused = error !== undefined && this.isRefusal(error);
    if (refused) {
      this.refuse(attempt, tried);
      this.endHopelessWaits(error);
    }
    if (tried) this.planNextTries();
    this.letIn();
    return refused && attempt.explores;
  }

  private endTry(attempt: Attempt): boolean {
    clearTimeout(attempt.takenTimer);
    return this.tries.delete(attempt);
  }

  private refuse(attempt: Attempt, tried: boolean): void {
    if (tried) {
      this.triesLeft = 0;
      this.triesRefused += 1;
    } else if (Number.isFinite(this.atOnce)) {
      this.atOnce = Math.max(0, this.atOnce - 1);
      if (attempt.reopens) setTimeout(() => this.reopen(), SHORTEST_PAUSE_MS);
    } else if (this.refusedInRow(attempt) >= REFUSALS_THAT_MEAN_FULL) {
      this.atOnce = this.open.size;
      this.pause();
    }
  }

  /** How many requests that were sent one after the other are refused by now. The refusals can come back in any order. */
  private refusedInRow({ number }: Attempt): number {
    const { refused } = this;
    refused.add(number);
    for (const old of refused) if (old < this.attempts - REMEMBERED_ATTEMPTS) refused.delete(old);
    let first = number;
    let last = number;
    while (refused.has(first - 1)) first -= 1;
    while (refused.has(last + 1)) last += 1;
    return last - first + 1;
  }

  private endHopelessWaits(refusal: LlmErrorMessage): void {
    this.lastRefusal = refusal;
    if (this.worksOnSomething()) {
      this.refusedAllSince = undefined;
      return;
    }
    this.refusedAllSince ??= performance.now();
    for (const waiting of this.line.splice(0)) {
      if (this.isHopeless(waiting)) waiting.endWait({ type: 'pointless', refusal });
      else this.line.push(waiting);
    }
  }

  /** A full provider can be slow as well. What it has taken, it will answer, and then there is a place for the next one. */
  private worksOnSomething(): boolean {
    const takenIfSentUntil = performance.now() - TAKEN_AFTER_MS;
    return [...this.open].some(({ answered, sentAt }) => answered || sentAt <= takenIfSentUntil);
  }

  // While the provider takes nothing at all, a person must not wait for longer than a request would ask again by itself.
  // Subagents wait until the provider is back, for example after a restart, unless the user limits that. Otherwise they all fail.
  private isHopeless({ background, since }: Pick<Waiting, 'background' | 'since'>): boolean {
    if (this.refusedAllSince === undefined || this.worksOnSomething()) return false;
    const usualMs = background && this.everAnswered ? Number.POSITIVE_INFINITY : HOPELESS_AFTER_MS;
    const patienceMs = (background ? this.patienceOfSubagents() : undefined) ?? usualMs;
    return performance.now() - Math.max(this.refusedAllSince, since) >= patienceMs;
  }

  /** Whether the provider has not even begun to work on the request, because it is full or cannot be reached. */
  private isRefusal(error: LlmErrorMessage): boolean {
    if (error.kind === 'rate_limit' || error.kind === 'overloaded') return true;
    // An address where nothing has ever answered is probably wrong, so there is nothing to wait for.
    if (error.kind === 'connection') return !error.retryable && this.everAnswered;
    return error.kind === 'status' && error.statusCode !== undefined && SERVER_IS_AWAY_STATUSES.has(error.statusCode);
  }

  private reopen(): void {
    this.atOnce += 1;
    this.reopened += 1;
    this.letIn();
  }

  private planNextTries(): void {
    if (this.tries.size > 0) return;
    if (this.triesTaken === 0) {
      if (this.triesRefused > 0) this.pause();
      return;
    }
    this.pauseMs = SHORTEST_PAUSE_MS;
    this.nextTries = Math.max(1, Math.min(this.triesTaken * 2 - this.triesRefused, this.atOnce));
  }

  private pause(): void {
    this.nextTries = 1;
    this.nextTriesAt = performance.now() + this.pauseMs;
    this.pauseMs = Math.min(this.pauseMs * 2, LONGEST_PAUSE_MS);
  }
}

/** Requests of subagents wait behind those that a person may be waiting for. Otherwise whoever asked first goes first. */
function goesFirst(one: Waiting, other: Waiting): boolean {
  return one.background === other.background ? one.ticket < other.ticket : !one.background;
}
