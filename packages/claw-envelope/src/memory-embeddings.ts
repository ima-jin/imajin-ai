import type { MemoryEmbeddingChoice } from './types';

// Intersection of the plugin's OpenAI-compatible families and kernel connectors.
const CONNECTORS = new Set(['openai', 'xai', 'zai', 'openrouter']);

/** Project only non-secret choices; reject credential/header/endpoint injection. */
export function validateMemoryEmbeddings(value: unknown): MemoryEmbeddingChoice {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('memoryEmbeddings requires an explicit connector and embedding model');
  }
  const choice = value as Record<string, unknown>;
  if (Object.keys(choice).some(key => key !== 'connector' && key !== 'model')
    || typeof choice.connector !== 'string' || !CONNECTORS.has(choice.connector)
    || typeof choice.model !== 'string' || !/^[a-z0-9][a-z0-9._:/-]{0,199}$/i.test(choice.model)
    || ['auto', 'default'].includes(choice.model.toLowerCase())) {
    throw new Error('memoryEmbeddings requires an explicit supported connector/model and no credentials');
  }
  return { connector: choice.connector, model: choice.model };
}

/** Pinned plugin contract: this marker is not a credential and never authenticates egress. */
export function memorySearchConfig(choice: MemoryEmbeddingChoice) {
  return {
    provider: 'imajin-memory',
    model: choice.model,
    fallback: 'none',
    remote: { baseUrl: 'http://127.0.0.1:8787/openai/v1', apiKey: 'imajin-local-proxy' },
  };
}
