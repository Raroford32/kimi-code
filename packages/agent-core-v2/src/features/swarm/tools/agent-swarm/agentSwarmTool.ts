import {
  DEFAULT_TOOL_RESULT_MAX_CHARS,
  type ToolResultBody,
  type ToolResultLimit,
  type ToolResultLimitContext,
  type ToolResultLimiter,
} from '@moonshot-ai/core/tool/result-limit';
import type { ToolExecuteContext, ToolPrepareContext, ToolPreparation, ToolReturn } from '@moonshot-ai/core/tool/types';
import { IAgentLoopService } from '#/agent/loop/loop';
import type { AgentToolContext, AgentToolFields } from '#/agent/toolExecutor/toolExecutor';
import {
  failedToolReturn,
  syntheticToolFailure,
  textToolReturn,
  type AgentToolPrepared,
} from '#/agent/toolExecutor/toolPrepared';
import { defaultToolResultLimiter } from '#/agent/toolExecutor/toolResultLimit';
import { ToolAccesses } from '#/tool/toolContract';
import { Error2, ErrorCodes } from '#/errors';
import { toInputJsonSchema } from '#/tool/input-schema';
import { renderPrompt } from '#/_base/utils/render-prompt';
import { IConfigService } from '#/app/config/config';
import { RuntimeCompactionStrategy } from '#/features/compaction/strategy';
import { ISessionSwarmService, type SessionSwarmTask } from '#/features/swarm/session/sessionSwarm';
import type { SwarmProgress } from '#/features/swarm/session/swarmProgress';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentSwarmService } from '#/features/swarm/agent/swarm';
import { resolveSwarmMaxSubagents, resolveSwarmTimeoutMs } from '#/features/swarm/configSection';
import { ISessionSubagentService } from '#/features/subagent/session/subagent';
import type { SubagentSpawnPlan } from '#/features/subagent/session/spawn';
import { ISessionTokenCountingService } from '#/features/tokenCounting/session/sessionTokenCounting';
import {
  agentSwarmToolInputSchema,
  IAgentSwarmTool,
  PROMPT_TEMPLATE_PLACEHOLDER,
  SWARM_RESUME_ONLY_WITH_MODEL_UNAVAILABLE,
  type AgentSwarmToolInput,
} from './agent-swarm';
import AGENT_SWARM_DESCRIPTION from './agent-swarm.md?raw';
import { SwarmProgressReporter } from './swarmProgressReporter';
import { clipSwarmResult, renderSwarmResult, type SwarmMemberResult } from './swarmResult';

const DEFAULT_SUBAGENT_TYPE = 'coder';

const MAX_FREE_CONTEXT_SHARE = 0.5;

const SWARM_MODE_OFF_MESSAGE =
  'Swarm mode is off, so AgentSwarm did not run and no subagents were started. Only the user can turn swarm mode on; do not call AgentSwarm again until they do. If the user asked for a swarm, tell them swarm mode is off and that they can turn it on with /swarm, or run /swarm <task> to start the task as a swarm. Otherwise, continue without AgentSwarm and do not mention swarm mode.';

const parametersByMaxSubagents = new Map<number | undefined, Record<string, unknown>>();

interface AgentSwarmSpawnSpec {
  readonly kind: 'spawn';
  readonly index: number;
  readonly item: string;
  readonly prompt: string;
}

interface AgentSwarmResumeSpec {
  readonly kind: 'resume';
  readonly index: number;
  readonly agentId: string;
  readonly item?: string;
  readonly prompt: string;
}

type AgentSwarmSpec = AgentSwarmSpawnSpec | AgentSwarmResumeSpec;

interface SwarmResult {
  readonly members: readonly SwarmMemberResult[];
  readonly text: string;
}

export class AgentSwarmTool implements IAgentSwarmTool {
  declare readonly _serviceBrand: undefined;
  readonly name = 'AgentSwarm' as const;
  readonly resultLimiter: ToolResultLimiter = {
    limit: (body, context) => this.limitResult(body, context),
  };

  readonly parameters: Record<string, unknown>;
  readonly description: string;

  private readonly callerAgentId: string;
  private readonly maxSubagents: number | undefined;
  private readonly results = new WeakMap<object, SwarmResult>();

  constructor(
    @ISessionSwarmService private readonly swarmService: ISessionSwarmService,
    @IAgentScopeContext private readonly scopeContext: IAgentScopeContext,
    @IAgentSwarmService private readonly swarmMode: IAgentSwarmService,
    @IConfigService private readonly config: IConfigService,
    @ISessionSubagentService private readonly subagents: ISessionSubagentService,
    @IAgentLoopService private readonly loop: IAgentLoopService,
    @ISessionTokenCountingService private readonly tokenCounting: ISessionTokenCountingService,
  ) {
    this.callerAgentId = scopeContext.agentId;
    // Read once: a change of the schema during a session would break the provider's prompt cache.
    this.maxSubagents = resolveSwarmMaxSubagents(config);
    this.parameters = agentSwarmParameters(this.maxSubagents);
    this.description = renderPrompt(AGENT_SWARM_DESCRIPTION, {
      SUPPORTED_COUNT: this.maxSubagents === undefined ? 'any number of' : `up to ${String(this.maxSubagents)}`,
    });
  }

  prepare({ args }: ToolPrepareContext<AgentSwarmToolInput>): ToolPreparation<AgentToolPrepared> {
    if (!this.swarmMode.isActive) {
      return syntheticToolFailure(SWARM_MODE_OFF_MESSAGE, { approvalRule: this.name });
    }
    const agentCount = (args.items?.length ?? 0) + Object.keys(args.resume_agent_ids ?? {}).length;
    return {
      type: 'execute',
      prepared: {
        accesses: ToolAccesses.all(),
        description: `Launching agent swarm: ${args.description}`,
        display: {
          kind: 'agent_call',
          agent_name: `swarm (${agentCount} subagents)`,
          prompt: args.description,
        },
        approvalRule: this.name,
      },
    };
  }

  async execute(
    ctx: ToolExecuteContext<AgentSwarmToolInput, AgentToolContext, AgentToolFields, AgentToolPrepared>,
  ): Promise<ToolReturn> {
    if (!this.swarmMode.isActive) return failedToolReturn(SWARM_MODE_OFF_MESSAGE);
    const reporter = new SwarmProgressReporter((fields) => ctx.set(fields));
    try {
      const members = await this.runSwarm(ctx.args, ctx.signal, ctx.call.id, (progress) => reporter.report(progress));
      const text = renderSwarmResult(members);
      this.results.set(ctx.call, { members, text });
      ctx.prepared.interruptionResult = () => ({ output: text, isError: true });
      return textToolReturn(text);
    } catch (error) {
      return failedToolReturn(error instanceof Error ? error.message : String(error));
    } finally {
      reporter.finish();
    }
  }

  private async runSwarm(
    args: AgentSwarmToolInput,
    signal: AbortSignal,
    toolCallId: string,
    onProgress: (progress: SwarmProgress) => void,
  ): Promise<SwarmMemberResult[]> {
    if ((args.items?.length ?? 0) === 0 && args.model !== undefined) {
      throw new Error2(ErrorCodes.VALIDATION_FAILED, SWARM_RESUME_ONLY_WITH_MODEL_UNAVAILABLE);
    }
    let plan: SubagentSpawnPlan | undefined;
    if ((args.items?.length ?? 0) > 0) {
      plan = await this.subagents.planSpawn({
        callerAgentId: this.callerAgentId,
        profileName: args.subagent_type,
        model: args.model,
      });
    }
    const profileName = plan?.profileName ?? DEFAULT_SUBAGENT_TYPE;
    const timeoutMs = resolveSwarmTimeoutMs(this.config);
    const specs = await createAgentSwarmSpecs(args, this.maxSubagents, (agentId) =>
      this.swarmService.getSwarmItem({ callerAgentId: this.callerAgentId, agentId }),
    );
    const tasks: SessionSwarmTask<AgentSwarmSpec>[] = specs.map((spec) => {
      const descriptionName = spec.kind === 'resume' ? 'resume' : profileName;
      const common = {
        data: spec,
        profileName: spec.kind === 'resume' ? 'subagent' : profileName,
        parentToolCallId: toolCallId,
        prompt: spec.prompt,
        description: childDescription(args.description, spec.index, descriptionName),
        swarmIndex: spec.index,
        runInBackground: false,
        swarmItem: spec.item,
        signal,
        timeout: timeoutMs,
      };
      if (spec.kind === 'resume') {
        return {
          ...common,
          kind: 'resume' as const,
          resumeAgentId: spec.agentId,
        };
      }
      return {
        ...common,
        kind: 'spawn' as const,
        plan: plan!,
      };
    });
    const results = await this.swarmService.run({
      callerAgentId: this.callerAgentId,
      tasks,
      onProgress,
    });
    return results.map(({ task, ...result }) => ({
      ...result,
      mode: task.kind === 'resume' ? 'resume' : undefined,
      item: task.data.item,
    }));
  }

  private async limitResult(body: ToolResultBody, context: ToolResultLimitContext): Promise<ToolResultLimit> {
    const result = this.results.get(context.call);
    if (result === undefined || typeof body !== 'string' || !body.startsWith(result.text)) {
      return defaultToolResultLimiter.limit(body, context);
    }
    if (body.length <= DEFAULT_TOOL_RESULT_MAX_CHARS) return { body, truncated: false };
    const { maxChars, maxRowChars } = this.charsForContextShare(result);
    if (body.length <= maxChars) return { body, truncated: false };
    const appended = body.slice(result.text.length);
    const outputPath = await context.preserve(result.text);
    return {
      body: clipSwarmResult(result.members, maxChars - appended.length, outputPath, maxRowChars) + appended,
      truncated: true,
    };
  }

  /** The rows of several thousand subagents alone can be more than the context holds. */
  private charsForContextShare({ members, text }: SwarmResult): { readonly maxChars: number; readonly maxRowChars: number } {
    const rowsOnly = clipSwarmResult(members, 0, '');
    const rowTokens = this.tokenCounting.estimateText(rowsOnly);
    const tokens = this.freeContextTokens() * MAX_FREE_CONTEXT_SHARE;
    const maxRowChars = Math.max(DEFAULT_TOOL_RESULT_MAX_CHARS, Math.floor((rowsOnly.length * tokens) / rowTokens));
    if (rowsOnly.length > maxRowChars) return { maxChars: maxRowChars, maxRowChars };
    const charsPerToken = text.length / this.tokenCounting.estimateText(text);
    const reportChars = Math.floor(Math.max(0, tokens - rowTokens) * charsPerToken);
    return { maxChars: Math.max(DEFAULT_TOOL_RESULT_MAX_CHARS, rowsOnly.length + reportChars), maxRowChars };
  }

  private freeContextTokens(): number {
    try {
      const compaction = new RuntimeCompactionStrategy(() => this.loop.resolveModelContext());
      const free = compaction.postCompactionMessageBudget(
        this.tokenCounting.statusSize(this.scopeContext.agentContext),
      );
      return Number.isFinite(free) ? free : 0;
    } catch {
      return 0;
    }
  }
}

function agentSwarmParameters(maxSubagents: number | undefined): Record<string, unknown> {
  let parameters = parametersByMaxSubagents.get(maxSubagents);
  if (parameters === undefined) {
    parameters = toInputJsonSchema(agentSwarmToolInputSchema(maxSubagents));
    parametersByMaxSubagents.set(maxSubagents, parameters);
  }
  return parameters;
}

async function createAgentSwarmSpecs(
  args: AgentSwarmToolInput,
  maxSubagents: number | undefined,
  getResumeItem: (agentId: string) => Promise<string | undefined>,
): Promise<AgentSwarmSpec[]> {
  const resumeEntries = Object.entries(args.resume_agent_ids ?? {}).map(([agentId, prompt]) => ({
    agentId: agentId.trim(),
    prompt: prompt.trim(),
  }));
  const items = (args.items ?? []).map((item) => item.trim());
  const itemCount = items.length;
  const resumeCount = resumeEntries.length;
  const totalCount = resumeCount + itemCount;
  if (!hasMinimumAgentSwarmInputs(itemCount, resumeCount)) {
    throw new Error2(
      ErrorCodes.VALIDATION_FAILED,
      'AgentSwarm requires at least 2 items unless resume_agent_ids is provided.',
    );
  }
  if (maxSubagents !== undefined && totalCount > maxSubagents) {
    throw new Error2(
      ErrorCodes.VALIDATION_FAILED,
      `AgentSwarm supports at most ${String(maxSubagents)} subagents.`,
      { details: { total: totalCount, max: maxSubagents } },
    );
  }
  const promptTemplate = normalizeOptionalString(args.prompt_template);
  if (items.length > 0 && promptTemplate === undefined) {
    throw new Error2(
      ErrorCodes.VALIDATION_FAILED,
      'prompt_template is required when items are provided.',
    );
  }
  if (promptTemplate !== undefined && !promptTemplate.includes(PROMPT_TEMPLATE_PLACEHOLDER)) {
    throw new Error2(
      ErrorCodes.VALIDATION_FAILED,
      `prompt_template must include the ${PROMPT_TEMPLATE_PLACEHOLDER} placeholder.`,
      { details: { placeholder: PROMPT_TEMPLATE_PLACEHOLDER } },
    );
  }

  const seenPrompts = new Map<string, number>();
  const specs: AgentSwarmSpec[] = [];
  for (const entry of resumeEntries) {
    specs.push({
      kind: 'resume',
      index: specs.length + 1,
      agentId: entry.agentId,
      item: await getResumeItem(entry.agentId),
      prompt: entry.prompt,
    });
  }
  if (items.length > 0) {
    const itemPromptTemplate = promptTemplate!;
    items.forEach((item, index) => {
      const prompt = itemPromptTemplate.split(PROMPT_TEMPLATE_PLACEHOLDER).join(item);
      const previousIndex = seenPrompts.get(prompt);
      if (previousIndex !== undefined) {
        throw new Error2(
          ErrorCodes.VALIDATION_FAILED,
          `Duplicate subagent prompts from items ${String(previousIndex)} and ${String(index + 1)}. AgentSwarm requires distinct subagents.`,
          { details: { previousIndex, index: index + 1 } },
        );
      }
      seenPrompts.set(prompt, index + 1);
      specs.push({
        kind: 'spawn',
        index: specs.length + 1,
        item,
        prompt,
      });
    });
  }
  return specs;
}

function hasMinimumAgentSwarmInputs(itemCount: number, resumeCount: number): boolean {
  return resumeCount > 0 || itemCount >= 2;
}

function childDescription(swarmDescription: string, index: number, profileName: string): string {
  return `${swarmDescription} #${String(index)} (${profileName})`;
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
