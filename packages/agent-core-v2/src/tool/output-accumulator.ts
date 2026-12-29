import { ResultExcerpt } from '@moonshot-ai/core/tool/result-excerpt';
import { sliceOnCodePointBoundary } from '@moonshot-ai/core/utils/code-points';
import type { ToolReturn } from '@moonshot-ai/core/tool/types';
import {
  failedToolReturn,
  textToolReturn,
  type AgentToolResultFields,
} from '#/agent/toolExecutor/toolPrepared';
import type { AgentToolResultData } from '#/agent/toolExecutor/toolResult';
import {
  DEFAULT_TOOL_RESULT_LIMITS,
  DEFAULT_TOOL_RESULT_MAX_CHARS,
  DEFAULT_TOOL_RESULT_MAX_RETAINED_CHARS,
  type ToolResultSpill,
} from './toolContract';

export type ToolOutputAccumulatorResult = AgentToolResultData & {
  readonly output: string;
  readonly brief?: string;
};

export interface ToolOutputLog {
  readonly read: (chars: number) => Promise<string>;
  readonly saved?: (() => Promise<unknown>) | undefined;
}

export class ToolOutputAccumulator {
  private readonly excerpt: ResultExcerpt | undefined;
  private readonly kept: string[] = [];
  private keptChars = 0;
  private loggedChars = 0;
  private totalCharsValue = 0;
  private saturated = false;
  private endsWithNewline = false;
  private waitingForLog = false;

  constructor(private readonly log?: ToolOutputLog) {
    this.excerpt = log === undefined ? undefined : new ResultExcerpt(DEFAULT_TOOL_RESULT_LIMITS);
  }

  get nChars(): number {
    return this.loggedChars + this.keptChars;
  }

  get totalChars(): number {
    return this.totalCharsValue;
  }

  write(text: string): void {
    this.totalCharsValue += text.length;
    if (this.saturated) return;
    const kept = sliceOnCodePointBoundary(text, DEFAULT_TOOL_RESULT_MAX_RETAINED_CHARS - this.nChars);
    if (kept.length !== text.length) this.saturated = true;
    if (kept.length === 0) return;
    this.endsWithNewline = kept.endsWith('\n');
    this.excerpt?.write(kept);
    if (this.log !== undefined && this.log.saved === undefined) {
      this.loggedChars += kept.length;
      return;
    }
    this.kept.push(kept);
    this.keptChars += kept.length;
    this.releaseLogged();
  }

  ok(message = '', options: { readonly brief?: string } = {}): ToolOutputAccumulatorResult {
    let finalMessage = message;
    if (finalMessage.length > 0 && !finalMessage.endsWith('.')) {
      finalMessage += '.';
    }
    const { output, spill } = this.result('', this.completionSpill(finalMessage));
    return {
      isError: false,
      output: output.length === 0 ? finalMessage : output,
      brief: options.brief,
      spill,
    };
  }

  error(
    message: string,
    options: { readonly brief?: string } = {},
  ): ToolOutputAccumulatorResult {
    const ownLine = message.length === 0 || this.nChars === 0 || this.endsWithNewline;
    return {
      isError: true,
      ...this.result(ownLine ? message : `\n${message}`, this.retentionSpill(message)),
      brief: options.brief,
    };
  }

  private result(suffix: string, spill: ToolResultSpill | undefined): Pick<ToolOutputAccumulatorResult, 'output' | 'spill'> {
    if (this.excerpt === undefined) return { output: this.kept.join('') + suffix, spill };
    const excerpt = this.excerpt.followedBy(suffix);
    if (excerpt.length <= DEFAULT_TOOL_RESULT_MAX_CHARS) return { output: excerpt.body, spill };
    const { nChars } = this;
    const readWhole = async (): Promise<string | undefined> => {
      const text = await this.readRetained();
      return text === undefined ? undefined : text.slice(0, nChars) + suffix;
    };
    return { output: excerpt.body, spill: { ...spill, excerpt, readWhole } };
  }

  private async readRetained(): Promise<string | undefined> {
    const kept = this.kept.join('');
    const { log, loggedChars } = this;
    if (log === undefined || loggedChars === 0) return kept;
    const logged = await log.read(loggedChars);
    return logged.length === loggedChars ? logged + kept : undefined;
  }

  // A log that failed once takes no more text, so what it does not have yet stays in memory.
  private releaseLogged(): void {
    if (this.log?.saved === undefined || this.waitingForLog || this.keptChars <= DEFAULT_TOOL_RESULT_MAX_CHARS) return;
    this.waitingForLog = true;
    const { length } = this.kept;
    void this.log.saved().then(() => {
      for (const { length: chars } of this.kept.splice(0, length)) {
        this.keptChars -= chars;
        this.loggedChars += chars;
      }
      this.waitingForLog = false;
      this.releaseLogged();
    }, () => {});
  }

  toToolReturn(
    ctx: { set(fields: Partial<AgentToolResultFields>): void },
    message = '',
    options: { readonly brief?: string } = {},
  ): ToolReturn {
    const result = this.ok(message, options);
    ctx.set({
      isError: false,
      ...(result.brief === undefined ? {} : { brief: result.brief }),
      ...(result.spill === undefined ? {} : { spill: result.spill }),
    });
    return textToolReturn(result.output);
  }

  toErrorToolReturn(
    ctx: { set(fields: Partial<AgentToolResultFields>): void },
    message: string,
    options: { readonly brief?: string } = {},
  ): ToolReturn {
    const result = this.error(message, options);
    ctx.set({
      ...(result.brief === undefined ? {} : { brief: result.brief }),
      ...(result.spill === undefined ? {} : { spill: result.spill }),
    });
    return failedToolReturn(result.output);
  }

  private retentionSpill(suffix?: string): ToolResultSpill | undefined {
    if (this.totalCharsValue <= this.nChars) return undefined;
    return {
      totalChars: this.totalCharsValue,
      suffix: suffix !== undefined && suffix.length > 0 ? suffix : undefined,
    };
  }

  private completionSpill(suffix: string): ToolResultSpill | undefined {
    const retentionSpill = this.retentionSpill();
    if (retentionSpill !== undefined) {
      return suffix.length > 0 ? { ...retentionSpill, suffix } : retentionSpill;
    }
    if (suffix.length === 0 || this.totalCharsValue <= DEFAULT_TOOL_RESULT_MAX_CHARS) {
      return undefined;
    }
    return { suffix };
  }
}
