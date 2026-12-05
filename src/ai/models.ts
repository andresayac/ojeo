import { anthropicModel, type ModelCall } from './agent.js';
import { openAiCompatibleModel } from './openai-compatible.js';
import type { AiCredentials } from './settings.js';

/**
 * The model client for an organization's credentials: Claude through
 * Anthropic's API, or a model behind an OpenAI-compatible API. Tests (and the
 * end-to-end suite) pass their own instead.
 */
export function modelFor(creds: AiCredentials, override?: ((apiKey: string) => ModelCall) | undefined): ModelCall {
  if (override) return override(creds.apiKey);
  return creds.provider === 'openai' ? openAiCompatibleModel({ baseUrl: creds.baseUrl ?? '', apiKey: creds.apiKey }) : anthropicModel(creds.apiKey);
}
