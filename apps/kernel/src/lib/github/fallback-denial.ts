const MAX_INSPECTION_BYTES = 1024 * 1024;

/** Inspect a bounded clone only; malformed/large replies remain the employee's response. */
async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.clone().body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(Buffer.concat(chunks).toString('utf8'));
      size += value.byteLength;
      if (size > MAX_INSPECTION_BYTES) return null;
      chunks.push(value);
    }
  } catch { return null; } finally {
    // Never await cancellation of a tee while the original response is unconsumed.
    void reader.cancel().catch(() => undefined);
  }
}

/** GitHub query operations are read-only. Ambiguous documents never enable replay. */
export function isReadOnlyGraphql(body: Uint8Array): boolean {
  try {
    const value = JSON.parse(Buffer.from(body).toString('utf8'));
    if (typeof value?.query !== 'string') return false;
    if (/\b(?:mutation|subscription)\b/i.test(value.query)) return false;
    const query = value.query.replace(/#[^\r\n]*/g, '').trim();
    return /^(?:query\b|\{)/.test(query);
  } catch { return false; }
}

function permissionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as { type?: unknown; message?: unknown };
  if (value.type === 'FORBIDDEN' || value.type === 'NOT_FOUND') return true;
  return value.type === undefined && typeof value.message === 'string'
    && /^resource not accessible(?:\b|:)/i.test(value.message);
}

function noReturnedData(data: unknown): boolean {
  if (data === null || data === undefined) return true;
  return typeof data === 'object' && !Array.isArray(data)
    && Object.values(data).every(value => value === null);
}

export async function isReplayableDenial(response: Response, graphql: boolean, readOnly: boolean): Promise<boolean> {
  if (graphql && !readOnly) return false;
  if ([401, 403, 404].includes(response.status)) return true;
  if (!graphql || response.status !== 200) return false;
  const value = await boundedJson(response) as { data?: unknown; errors?: unknown } | null;
  return !!value && noReturnedData(value.data) && Array.isArray(value.errors)
    && value.errors.length > 0 && value.errors.every(permissionError);
}
