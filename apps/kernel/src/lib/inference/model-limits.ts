/** Positive, finite provider metadata only; malformed limits are not estimates. */
export function tokenLimit(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export interface ModelLimits {
  contextWindow: number | null;
  maxOutputTokens: number | null;
}

/**
 * Explicit published families only. Never prefix-match an unknown future model.
 * Sources: platform.claude.com/docs/en/about-claude/models/overview and
 * platform.openai.com/docs/models/gpt-4.1 (reviewed 2026-12-14).
 * Provider metadata always takes precedence, independently for each limit.
 */
const FAMILY_LIMITS: Readonly<Record<string, Readonly<Record<string, readonly [number, number]>>>> = {
  anthropic: {
    'claude-fable-5-2': [1_000_000, 128_000],
    'claude-fable-5-1': [1_000_000, 128_000],
    'claude-fable-5': [1_000_000, 128_000],
    'claude-opus-5-5': [1_000_000, 128_000],
    'claude-opus-5': [1_000_000, 128_000],
    'claude-opus-4-8': [1_000_000, 128_000],
    'claude-opus-4-7': [1_000_000, 128_000],
    'claude-opus-4-6': [1_000_000, 128_000],
    'claude-opus-4-5': [200_000, 64_000],
    'claude-sonnet-5-5': [1_000_000, 128_000],
    'claude-sonnet-5': [1_000_000, 128_000],
    'claude-sonnet-4-6': [1_000_000, 128_000],
    'claude-sonnet-4-5': [200_000, 64_000],
    'claude-haiku-5-5': [1_000_000, 128_000],
    'claude-haiku-4-5': [200_000, 64_000],
  },
  openai: { 'gpt-4.1': [1_047_576, 32_768] },
};

export function modelLimits(connector: string, modelId: string, metadata?: Partial<ModelLimits>): ModelLimits {
  // Dates are version pins of a known family, not a license to guess future versions.
  const family = modelId.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, '').replace(/-latest$/, '');
  const fallback = FAMILY_LIMITS[connector]?.[family];
  return {
    contextWindow: tokenLimit(metadata?.contextWindow) ?? fallback?.[0] ?? null,
    maxOutputTokens: tokenLimit(metadata?.maxOutputTokens) ?? fallback?.[1] ?? null,
  };
}
