import type { FunctionToolDefinition, SamplingSettings } from './types.js';

export const ANTHROPIC_BASE_URL = 'https://api.anthropic.com/v1';

export function anthropicEndpoint(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (url.origin !== 'https://api.anthropic.com' || url.username || url.password || url.search || url.hash ||
      !/^\/v1(?:\/messages)?\/?$/.test(url.pathname)) {
    throw new Error('Anthropic Messages requires https://api.anthropic.com/v1');
  }
  return ANTHROPIC_BASE_URL + '/messages';
}

// Keep these functions browser-safe. Studio embeds the same implementation
// in the prompt preview as the adapter uses to construct its request.
export function anthropicCapabilities(model: string): {
  efforts: string[]; thinking: 'always' | 'adaptive' | 'manual' | 'none';
} {
  const id = model.trim().replace(/-\d{8}$/, '');
  const all = ['low', 'medium', 'high', 'xhigh', 'max'];
  const limited = ['low', 'medium', 'high', 'max'];
  if (/^claude-(?:(?:fable|mythos)-5(?:-[12])?|opus-5-[56]|sonnet-5-6)$/.test(id)) {
    return { efforts: all, thinking: 'always' };
  }
  if (/^claude-(?:opus-4-[78]|opus-5|sonnet-5(?:-5)?|haiku-5-5)$/.test(id)) {
    return { efforts: all, thinking: 'adaptive' };
  }
  if (/^claude-(?:opus|sonnet)-4-6$/.test(id)) return { efforts: limited, thinking: 'adaptive' };
  if (id === 'claude-mythos-preview') return { efforts: limited, thinking: 'always' };
  // Older manual-thinking models require a separate numeric budget. Do not
  // imply an effort selection will enable adaptive thinking on those models.
  if (/^claude-(?:opus|sonnet|haiku)-4-5$/.test(id)) return { efforts: [], thinking: 'manual' };
  return { efforts: [], thinking: 'none' };
}

export function anthropicRequestSettings(model: string, effort: SamplingSettings['reasoningEffort'], maxOutputTokens?: number) {
  const capabilities = anthropicCapabilities(model);
  if (effort !== undefined && !capabilities.efforts.includes(effort)) {
    throw new Error('Unsupported Anthropic reasoning effort for ' + model + ': ' + effort);
  }
  return {
    max_tokens: maxOutputTokens ?? 8192,
    ...(effort && capabilities.thinking === 'adaptive' ? { thinking: { type: 'adaptive' } } : {}),
    ...(effort ? { output_config: { effort } } : {}),
  };
}

export function anthropicTool({ name, description, parameters }: FunctionToolDefinition['function']) {
  let schema = parameters;
  // Claude disallows root unions. For this closed two-field object, requiring
  // any field means exactly controls, drafts, or both. Preserve custom schemas.
  if (name === 'update_decisions' && parameters.type === 'object' && parameters.additionalProperties === false &&
      Object.keys(parameters).length === 4 &&
      JSON.stringify(Object.keys(parameters.properties ?? {}).sort()) === '["controls","drafts"]' &&
      JSON.stringify(parameters.anyOf) === '[{"required":["controls"]},{"required":["drafts"]}]') {
    schema = { type: 'object', properties: parameters.properties, additionalProperties: false, minProperties: 1 };
  }
  for (const keyword of ['anyOf', 'oneOf', 'allOf']) {
    if (Object.hasOwn(schema, keyword)) throw new Error('Anthropic Messages does not support top-level ' + keyword + ' in the ' + name + ' tool schema');
  }
  return { name, description, input_schema: schema };
}

export function validateAnthropicSettings(provider: {
  baseUrl?: string; model: string; seed?: number; temperature?: number; topP?: number;
  reasoningEffort?: SamplingSettings['reasoningEffort'];
}): void {
  anthropicEndpoint(provider.baseUrl ?? ANTHROPIC_BASE_URL);
  if (provider.seed !== undefined || provider.temperature !== undefined || provider.topP !== undefined) {
    throw new Error('Omit seed, temperature and topP for the Anthropic Messages adapter');
  }
  anthropicRequestSettings(provider.model, provider.reasoningEffort);
}
