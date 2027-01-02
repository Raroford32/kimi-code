import { pick } from 'radashi';

import type {
  LlmModelSpec,
  LlmRequestModel,
  LlmSampling,
  ResponseFormat,
} from '#/llm/request';

import { SyntaxRequestFormatError } from '../errors';
import type { PassContext } from '../pipeline';
import type { LlmModule, Protocol } from '../protocol';
import { outputLimitOf } from './output-limit';

export function withProtocolCapabilities(
  spec: LlmModelSpec,
  protocol: Pick<Protocol, 'capability'>,
): LlmModelSpec {
  const inferredCapabilities = protocol.capability?.(spec.name);
  if (inferredCapabilities === undefined) return spec;

  const explicitCapabilities = spec.capability;
  return {
    ...spec,
    capability: {
      ...inferredCapabilities,
      ...explicitCapabilities,
    },
  };
}

export interface ModelLegality {
  readonly sampling: readonly (keyof LlmSampling)[];
  readonly responseFormats?: readonly ResponseFormat['type'][];
  readonly requiresOutputLimit?: boolean;
  readonly usualOutputLimit?: (model: LlmModelSpec) => number;
  readonly clampToRemainingWindow?: boolean;
  readonly fillMaxOutputTokens?: (model: LlmModelSpec, usedTokens: number | undefined) => number | undefined;
  readonly verify?: (model: LlmRequestModel, ctx: PassContext) => void;
}

export function legalizeModel(
  module: LlmModule,
  legality: ModelLegality,
  keepCacheKey: boolean,
  ctx: PassContext,
): LlmRequestModel {
  const { model } = module;
  const format = model.responseFormat?.type;
  if (format !== undefined && legality.responseFormats !== undefined && !legality.responseFormats.includes(format)) {
    throw new SyntaxRequestFormatError(`The '${format}' response format is not supported by this protocol.`);
  }
  const legal: LlmRequestModel = {
    ...model,
    cacheKey: keepCacheKey ? model.cacheKey : undefined,
    sampling: model.sampling === undefined ? undefined : pick(model.sampling, [...legality.sampling]),
    maxOutputTokens: outputLimitOf(model, module.content.usedTokens, legality),
  };
  legality.verify?.(legal, ctx);
  return legal;
}
