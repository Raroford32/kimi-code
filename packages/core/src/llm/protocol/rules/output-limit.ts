import type { LlmModelSpec, LlmRequestModel } from '#/llm/request';

import type { ModelLegality } from './model';

export const SMALLEST_USEFUL_OUTPUT_LIMIT = 4000;
const WINDOW_MARGIN_RATIO = 0.02;

function restOfWindow({ maxContextSize }: LlmModelSpec, usedTokens: number | undefined, marginRatio = 0): number | undefined {
  if (maxContextSize === undefined || maxContextSize <= 0 || usedTokens === undefined) return undefined;
  return maxContextSize - usedTokens - Math.ceil(maxContextSize * marginRatio);
}

export function safeRestOfWindow(spec: LlmModelSpec, usedTokens: number | undefined): number | undefined {
  return restOfWindow(spec, usedTokens, WINDOW_MARGIN_RATIO);
}

function wantedOutputLimit(
  { maxOutputTokens, spec }: LlmRequestModel,
  usedTokens: number | undefined,
  legality: ModelLegality,
): number | undefined {
  const rest = Math.max(restOfWindow(spec, usedTokens) ?? Infinity, SMALLEST_USEFUL_OUTPUT_LIMIT);
  if (typeof maxOutputTokens === 'number' && maxOutputTokens > 0) {
    return legality.clampToRemainingWindow === false ? maxOutputTokens : Math.min(maxOutputTokens, rest);
  }
  if (legality.requiresOutputLimit === true) {
    return legality.fillMaxOutputTokens?.(spec, usedTokens) ?? legality.usualOutputLimit?.(spec);
  }
  if (maxOutputTokens === 'none') return undefined;
  const filled = legality.fillMaxOutputTokens?.(spec, usedTokens);
  if (filled !== undefined || maxOutputTokens !== 'rest-of-window' || rest === Infinity) return filled;
  return rest;
}

export function outputLimitOf(
  model: LlmRequestModel,
  usedTokens: number | undefined,
  legality: ModelLegality,
): number | undefined {
  const wanted = wantedOutputLimit(model, usedTokens, legality);
  if (wanted === undefined) return undefined;
  const { refusedFrom = Infinity, countsPrompt = false } = model.endpointOutputLimit ?? {};
  let limit = wanted;
  if (limit >= refusedFrom) {
    const usual = legality.usualOutputLimit?.(model.spec) ?? Infinity;
    if (usual < refusedFrom) limit = usual;
    else if (legality.requiresOutputLimit === true) limit = Math.floor(refusedFrom / 2);
    else return undefined;
  }
  const rest = countsPrompt ? safeRestOfWindow(model.spec, usedTokens) : undefined;
  if (rest === undefined || limit <= rest) return limit;
  return legality.requiresOutputLimit === true ? Math.min(limit, Math.max(rest, SMALLEST_USEFUL_OUTPUT_LIMIT)) : undefined;
}
