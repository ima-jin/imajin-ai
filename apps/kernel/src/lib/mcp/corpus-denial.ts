export function corpusDenial(scope: string) {
  return ['corpus:read', 'corpus:write'].includes(scope)
    ? { structuredContent: { status: 403, requiredScope: scope } } : {};
}

export function corpusErrorDenial(error: unknown, scope: string) {
  return error instanceof Error && 'status' in error && error.status === 403
    ? corpusDenial(scope) : {};
}

/** Corpus permission refusals are HTTP 403 in both MCP transport eras. */
export function corpusAuthorizationStatus(response: object): number | undefined {
  const result = (response as { result?: { structuredContent?: { status?: number; requiredScope?: string } } }).result;
  const content = result?.structuredContent;
  return content?.status === 403 && ['corpus:read', 'corpus:write'].includes(content.requiredScope ?? '')
    ? 403 : undefined;
}
