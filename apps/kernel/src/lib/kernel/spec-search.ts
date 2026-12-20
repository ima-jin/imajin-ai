import { parse } from 'yaml';
import { SERVICES } from '@imajin/config';
import { listApiSpecServices, readApiSpec, SPEC_MAX_CHARS } from './api-specs';

export interface SpecSource {
  service: string;
  endpoint: string;
  document: unknown;
}

export interface SpecSearchHit {
  service: string;
  endpoint: string;
  method: string;
  path: string;
  summary: string | null;
  matchingFields: { field: string; value: string }[];
  'x-ui'?: unknown;
}

const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace']);

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

/** Field paths use JSON Pointer escaping; values are literal, not regex queries. */
function matchingFields(
  value: unknown, query: string, field = '', ancestors = new Set<unknown>(),
): SpecSearchHit['matchingFields'] {
  if (typeof value === 'string') {
    return value.toLowerCase().includes(query) ? [{ field, value }] : [];
  }
  if (ancestors.has(value) || ancestors.size >= 64) return [];
  const visited = new Set(ancestors).add(value);
  return Object.entries(recordOrArray(value)).flatMap(([key, child]) =>
    matchingFields(child, query, `${field}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`, visited));
}

function recordOrArray(value: unknown): object {
  return Array.isArray(value) ? value : record(value);
}

/** Search operation fields and shared path parameters, never unrelated components. */
export function searchSpecSources(sources: SpecSource[], query: string): SpecSearchHit[] {
  const needle = query.toLowerCase();
  return sources.flatMap(({ service, endpoint, document }) =>
    Object.entries(record(record(document).paths)).flatMap(([path, item]) =>
      Object.entries(record(item)).flatMap(([method, operation]) => {
        if (!METHODS.has(method) || Object.keys(record(operation)).length === 0) return [];
        const op = record(operation);
        const fields = matchingFields({
          method: method.toUpperCase(), path, ...op,
          ...(record(item).parameters ? { pathParameters: record(item).parameters } : {}),
        }, needle);
        if (fields.length === 0) return [];
        return [{
          service, endpoint, method: method.toUpperCase(), path,
          summary: typeof op.summary === 'string' ? op.summary : null,
          matchingFields: fields,
          ...(op['x-ui'] === undefined ? {} : { 'x-ui': op['x-ui'] }),
        }];
      })));
}

function parseSpec(text: string): unknown {
  if (text.length > SPEC_MAX_CHARS) throw new Error('Spec exceeds size limit');
  const document: unknown = parse(text, { maxAliasCount: 100 });
  if (typeof record(document).openapi !== 'string' || !record(document).paths) {
    throw new Error('Invalid OpenAPI document');
  }
  return document;
}

/** Only manifest-selected loopback destinations; never forward caller credentials. */
async function remoteSpec(service: string, port: number): Promise<SpecSource> {
  const endpoint = service === 'corpus' ? '/registry/api/specs/corpus' : `/${service}/api/spec`;
  const path = service === 'corpus' ? '/spec' : endpoint;
  const response = await fetch(`http://localhost:${port}${path}`, {
    signal: AbortSignal.timeout(3000), redirect: 'error', cache: 'no-store',
  });
  if (!response.ok) throw new Error('Spec unavailable');
  // Bound the streamed body before parsing, not just the advertised length.
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Spec body unavailable');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > SPEC_MAX_CHARS) throw new Error('Spec exceeds size limit');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return { service, endpoint, document: parseSpec(Buffer.concat(chunks).toString('utf8')) };
}

/** Local connector specs plus every HTTP service in the canonical manifest. */
export async function loadSearchSpecs(root: SpecSource): Promise<{
  sources: SpecSource[];
  unavailableServices: string[];
}> {
  const local = listApiSpecServices();
  const names = [...new Set([
    ...local,
    ...SERVICES.filter((s) => s.name !== 'kernel' && !s.externalUrl && !s.wwwPath && s.devPort > 0)
      .map((s) => s.name),
  ])].sort((a, b) => a.localeCompare(b));
  const sources = [root];
  const unavailableServices: string[] = [];
  await Promise.all(names.map(async (service) => {
    try {
      if (local.includes(service)) {
        const spec = readApiSpec(service);
        if (!spec || spec.truncated) throw new Error('Spec unavailable');
        sources.push({ service, endpoint: spec.endpoint, document: parseSpec(spec.content) });
      } else {
        const definition = SERVICES.find((s) => s.name === service)!;
        const port = process.env.NODE_ENV === 'production' ? definition.prodPort : definition.devPort;
        sources.push(await remoteSpec(service, port));
      }
    } catch {
      unavailableServices.push(service);
    }
  }));
  sources.sort((a, b) => a.service.localeCompare(b.service));
  unavailableServices.sort((a, b) => a.localeCompare(b));
  return { sources, unavailableServices };
}
