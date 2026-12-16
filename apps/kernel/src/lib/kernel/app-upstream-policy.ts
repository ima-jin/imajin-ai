import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ExternalMcpError, memberDidSchema } from './external-mcp-policy';

export const UPSTREAM_READ_SCOPE = 'connectors:upstream:read';
export const UPSTREAM_WRITE_SCOPE = 'connectors:upstream:write';
const identifier = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
// Exact, canonical paths only. No URL, query, fragment, escaped separators or traversal.
const path = z.string().min(1).max(1024).regex(/^\/[a-zA-Z0-9/_-]*$/)
  .refine(value => !value.includes('//') && !/\s/.test(value));
const method = z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const parameterName = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const parameterBound = z.object({
  type: z.literal('positive-integer'),
  maxDigits: z.number().int().min(1).max(20).default(20),
}).strict();
const templateParameter = /^\{([a-z][a-z0-9_]{0,63})\}$/;
const declaredPath = z.object({
  path: z.string().min(1).max(1024)
    .refine(value => value.startsWith('/') && !value.includes('//') && !/\s/.test(value)
      && value.split('/').slice(1).every(segment => /^[a-zA-Z0-9_-]*$/.test(segment) || templateParameter.test(segment))),
  methods: z.array(method).min(1).max(7),
  pathParameters: z.record(parameterName, parameterBound).optional(),
}).strict().refine(entry => {
  const names = entry.path.split('/').flatMap(segment => {
    const match = templateParameter.exec(segment);
    return match ? [match[1]] : [];
  });
  const declared = Object.keys(entry.pathParameters ?? {});
  return new Set(names).size === names.length && names.length <= 16
    && names.length === declared.length && names.every(name => declared.includes(name));
}, 'Every template parameter requires exactly one bound; unused bounds are forbidden');
// Never accept credential selectors, including in declarations.
const queryName = z.string().regex(/^[a-zA-Z]\w{0,63}$/)
  .refine(value => !/(?:authorization|cookie|credential|secret|token|key|password)/i.test(value));
const queryValue = z.string().max(1024).regex(/^[a-zA-Z0-9._~+/=,@ -]*$/)
  .refine(value => !value.startsWith('/'));
const query = z.record(queryName, queryValue)
  .refine(value => Object.keys(value).length <= 16);
const requestHeaders = z.object({
  'If-Match': z.string().min(1).max(1024).regex(/^[\x20-\x7e]+$/).optional(),
}).strict();
const origin = z.string().max(512).refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value && !url.username && !url.password;
  } catch { return false; }
});
const declaration = z.object({
  id: identifier, origin,
  // Deliberately not arbitrary headers: never overwrite Host, Cookie or routing metadata.
  credentialHeader: z.enum(['Authorization', 'X-API-Key']).default('Authorization'),
  credentialPrefix: z.enum(['Bearer ', '']).default('Bearer '),
  requireIntent: z.boolean().default(true),
  // Keep the declared query surface bounded independently of each call's query count.
  queryParameters: z.array(queryName).max(32)
    .refine(values => new Set(values).size === values.length).optional(),
  paths: z.array(declaredPath).min(1).max(64),
}).strict();
export const upstreamDeclarations = z.object({
  upstreams: z.array(declaration).max(16).refine(values => new Set(values.map(item => item.id)).size === values.length),
}).strict();
export const storedUpstreamDeclarations = upstreamDeclarations.extend({
  upstreams: z.array(declaration.extend({ requireIntent: z.boolean().default(false) })).max(16)
    .refine(values => new Set(values.map(item => item.id)).size === values.length),
});
export type AppUpstream = z.infer<typeof declaration>;
export const upstreamSelector = z.object({ appDid: memberDidSchema, upstreamId: identifier }).strict();
export const upstreamConnectionInput = upstreamSelector.extend({
  // Member explicitly approves the destination rather than trusting an app's selector.
  origin,
  binding: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  secret: z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/),
  orgContextDid: memberDidSchema.optional(),
}).strict();
export const upstreamIntent = z.object({
  domain: z.literal('app-upstream-call-v1'),
  signerDid: memberDidSchema, memberDid: memberDidSchema, appDid: memberDidSchema,
  upstreamId: identifier, method, path,
  query: query.optional(),
  headers: requestHeaders.optional(),
  bodyHash: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  nonce: z.string().min(16).max(128).regex(/^[a-zA-Z0-9_-]+$/),
  signature: z.string().regex(/^[a-fA-F0-9]{128}$/),
}).strict();
export type UpstreamIntent = z.infer<typeof upstreamIntent>;
export const upstreamCallInput = z.object({
  memberDid: memberDidSchema, upstreamId: identifier, path, method,
  intent: upstreamIntent.optional(),
  query: query.optional(),
  headers: requestHeaders.optional(),
  body: z.string().max(12_000).refine(value => {
    try { JSON.parse(value); return true; } catch { return false; }
  }).optional(),
  // Bounded reason codes cannot carry provider output, arguments or a credential.
  reason: z.enum(['member-request', 'app-workflow', 'scheduled-task']).optional(),
}).strict().refine(call => !['GET', 'HEAD'].includes(call.method) || call.body === undefined);
export type AppUpstreamCall = z.infer<typeof upstreamCallInput>;
export function parseUpstream<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new ExternalMcpError(400, 'Invalid upstream input');
  return result.data;
}
function matchesDeclaredPath(entry: AppUpstream['paths'][number], concrete: string): boolean {
  const segments = concrete.split('/');
  const template = entry.path.split('/');
  return segments.length === template.length && template.every((segment, index) => {
    const parameter = templateParameter.exec(segment);
    if (!parameter) return segment === segments[index];
    const bound = entry.pathParameters?.[parameter[1]];
    return bound?.type === 'positive-integer' && /^[1-9]\d{0,19}$/.test(segments[index])
      && segments[index].length <= bound.maxDigits;
  });
}
export function upstreamProvider(target: Pick<AppUpstream, 'origin'>) {
  return new URL(target.origin).hostname.toLowerCase();
}
function sortedPermissions(values: string[]): string[] {
  return [...new Set(values)].sort((left, right) => left < right ? -1 : Number(left > right));
}
/** Operation permissions only: queries and parameter bounds are separate consent. */
export function upstreamPermissions(target: Pick<AppUpstream, 'paths'>): string[] {
  return sortedPermissions(target.paths.flatMap(entry => entry.methods.map(verb => `${verb} ${entry.path}`)));
}
export function upstreamQueryPermissions(target: Pick<AppUpstream, 'queryParameters'>): string[] {
  return sortedPermissions((target.queryParameters ?? []).map(name => `QUERY ${name}`));
}
/** Keep the existing member approval surface complete, including every bound. */
export function upstreamConsentPermissions(target: Pick<AppUpstream, 'paths' | 'queryParameters'>): string[] {
  const bounds = target.paths.flatMap(entry => {
    const parameters = entry.pathParameters ?? {};
    const tuple = sortedPermissions(Object.keys(parameters)).map(name => {
      const bound = parameters[name];
      return `{${name}} ${bound.type} maxDigits=${bound.maxDigits}`;
    }).join('; ');
    // Independent sets lose correlations when a template is regrouped.
    return tuple ? entry.methods.map(verb => `PARAM ${verb} ${entry.path} ${tuple}`) : [];
  });
  return sortedPermissions([...upstreamPermissions(target), ...upstreamQueryPermissions(target), ...bounds]);
}
/** Serialize only validated scalar selectors, never concatenate caller query text. */
export function upstreamCallUrl(target: AppUpstream, call: AppUpstreamCall): string {
  assertDeclaredCall(target, call);
  const url = new URL(call.path, target.origin);
  for (const [name, value] of Object.entries(call.query ?? {}).sort(([left], [right]) => left.localeCompare(right, 'en'))) {
    url.searchParams.set(name, value);
  }
  return url.toString();
}
export function upstreamBinding(appDid: string, target: AppUpstream) {
  return createHash('sha256').update(JSON.stringify([
    appDid, target.id, target.origin, target.credentialHeader, target.credentialPrefix,
    upstreamConsentPermissions(target),
  ])).digest('hex');
}
export function assertDeclaredCall(target: AppUpstream, call: AppUpstreamCall) {
  // Keep this boundary fail-closed even for internal callers bypassing route parsing.
  if (!path.safeParse(call.path).success) throw new ExternalMcpError(403, 'Undeclared upstream path or method');
  if (Object.keys(call.query ?? {}).some(name => !target.queryParameters?.includes(name))) {
    throw new ExternalMcpError(403, 'Undeclared upstream query parameter');
  }
  if (!target.paths.some(entry => entry.methods.includes(call.method) && matchesDeclaredPath(entry, call.path))) {
    throw new ExternalMcpError(403, 'Undeclared upstream path or method');
  }
  if (!['GET', 'HEAD'].includes(call.method) && !call.reason) {
    throw new ExternalMcpError(400, 'Mutating upstream calls require a reason');
  }
}
