import type { LlmPolicy } from '#/llm/policy/policy';
import { outputLimitOf, SMALLEST_USEFUL_OUTPUT_LIMIT } from '#/llm/protocol/rules/output-limit';
import type { EndpointOutputLimit, LlmRequest, LlmRequestModel } from '#/llm/request';
import { llmStatusErrorMessage, type LlmErrorMessage } from '#/llm/response';

const OUTPUT_LIMIT_MESSAGE = /max[_ ]?(?:completion|output|new)?[_ ]?tokens|(?:maximum|output) tokens|\bcompletion\b/i;

const BAD_REQUEST_STATUSES = new Set([400, 413, 422]);

function whyRefused(error: LlmErrorMessage, sent: number, usual: number | undefined): 'too-large' | 'prompt-too-long' | undefined {
  const refusal = llmStatusErrorMessage(error);
  if (refusal?.statusCode === undefined || !BAD_REQUEST_STATUSES.has(refusal.statusCode)) return undefined;
  if (!OUTPUT_LIMIT_MESSAGE.test(refusal.message) && (usual === undefined || sent <= usual)) return undefined;
  if (refusal.kind === 'context_overflow') return 'prompt-too-long';
  return refusal.kind === 'status' ? 'too-large' : undefined;
}

function routeOf({ protocol, endpoint, model }: LlmRequest): string {
  return JSON.stringify([
    protocol.recoveryKey ?? protocol.name,
    endpoint?.baseUrl ?? endpoint?.defaultBaseUrl,
    model.spec.provider,
    model.spec.name,
  ]);
}

function combined(known: EndpointOutputLimit | undefined, learned: EndpointOutputLimit): EndpointOutputLimit {
  const refusedFrom = Math.min(known?.refusedFrom ?? Infinity, learned.refusedFrom ?? Infinity);
  return {
    refusedFrom: refusedFrom === Infinity ? undefined : refusedFrom,
    countsPrompt: known?.countsPrompt === true || learned.countsPrompt === true || undefined,
  };
}

export function createOutputLimitPolicy(): LlmPolicy {
  const learnedByRoute = new Map<string, EndpointOutputLimit>();
  return {
    resolvers: [{
      id: 'output-limit',
      resolve: async (request) => {
        const learned = learnedByRoute.get(routeOf(request));
        if (learned === undefined) return request;
        return { ...request, model: { ...request.model, endpointOutputLimit: combined(request.model.endpointOutputLimit, learned) } };
      },
    }],
    recoveries: [{
      propose: ({ error, resolvedRequest }) => {
        const legality = resolvedRequest?.protocol.base.legality;
        if (resolvedRequest === undefined || legality === undefined) return undefined;
        const { model, content: { usedTokens } } = resolvedRequest;
        const sent = outputLimitOf(model, usedTokens, legality);
        if (sent === undefined) return undefined;
        const reason = whyRefused(error, sent, legality.usualOutputLimit?.(model.spec));
        if (reason === undefined) return undefined;

        const endpointOutputLimit = combined(
          model.endpointOutputLimit,
          reason === 'too-large' ? { refusedFrom: sent } : { countsPrompt: true },
        );
        let change: Partial<LlmRequestModel> = { endpointOutputLimit };
        let next = outputLimitOf({ ...model, ...change }, usedTokens, legality);
        if (next === sent) {
          next = legality.requiresOutputLimit === true ? Math.floor(sent / 2) : undefined;
          change = { ...change, maxOutputTokens: next ?? 'none' };
        }
        if (next !== undefined && next < SMALLEST_USEFUL_OUTPUT_LIMIT) return undefined;
        return {
          strategy: 'output-limit',
          action: String(next ?? 'none'),
          rewrite: (request) => ({ ...request, model: { ...request.model, ...change } }),
        };
      },
    }],
    validate: ({ request }) => {
      const { endpointOutputLimit } = request.model;
      if (endpointOutputLimit !== undefined) {
        const route = routeOf(request);
        learnedByRoute.set(route, combined(learnedByRoute.get(route), endpointOutputLimit));
      }
      return undefined;
    },
  };
}
