/**
 * Vault field-name grammar (#2699) — the ONE parser for `<namespace>:<name>`
 * field names. Every vault route that reads or writes a field name, the admin
 * Set dialog, and every helper that asks "which namespace is this field in?"
 * delegates here; nothing else may `split(':')`, `startsWith('<ns>:')`, or carry
 * its own field-name regex (pinned by `__tests__/field-grammar.consistency.test.ts`).
 *
 * Client-safe by design: imported by `app/admin/vault/*` client components, so
 * this module must never pull in a server-only dependency (db, node:crypto, …).
 *
 * ## Grammar
 *   field     = segment *( ":" segment )
 *   segment   = ALNUM *( ALNUM / "." / "_" / "-" )
 *
 * The first segment is the NAMESPACE when more than one segment is present;
 * everything after the first `:` is the NAME (and may itself contain colons,
 * e.g. a DID: `discord-bot-token:did:imajin:abc`). A single segment has no
 * namespace (`GH_TOKEN`, `github-org-provisioning`). Empty segments
 * (`a::b`, `a:`, `:a`), whitespace, and any other character are rejected.
 *
 * Parsing never transforms case or content — whoever types the field name owns
 * the exact string that is looked up later (#2445). The only normalisation is
 * trimming surrounding whitespace, which every route already did.
 */

/** One `:`-delimited segment. Starts alphanumeric; the rest adds `. _ -`. Linear — no nested quantifiers. */
const SEGMENT = /^[a-z\d][\w.-]*$/i;

const SEPARATOR = ':';

/** Namespace of kernel self-provisioned secrets: `internal-secret:<purpose>` (#2245). */
export const INTERNAL_SECRET_NAMESPACE = 'internal-secret';

/** Field-name prefix every self-provisioned internal secret lives under. */
export const INTERNAL_SECRET_FIELD_PREFIX = `${INTERNAL_SECRET_NAMESPACE}${SEPARATOR}`;

/** Namespace of a #2242-minted keypair's sealed private key: `vault-minted-key:<did>`. */
export const MINTED_KEY_NAMESPACE = 'vault-minted-key';

/** Imported third-party credentials have immutable proposal-derived fields. */
export const IMPORTED_KEY_NAMESPACE = 'vault-imported-key';
/** Group signing seeds are private to the countersigned group custody rail. */
export const GROUP_KEY_NAMESPACE = 'vault-group-key';

/** SSH CA seeds are kernel-only, with no generic fetch or export surface. */
export const SSH_CA_NAMESPACE = 'vault-ssh-ca';
/** Financial fields are released only through the bank-details disclosure rail. */
export const BANK_DETAILS_NAMESPACE = 'bank-details';
/** Member credentials are usable only by the kernel's outbound MCP transport. */
export const EXTERNAL_MCP_NAMESPACE = 'external-mcp-key';
/** Provider-bound org credentials remain private to the kernel transport. */
export const CONNECTOR_NAMESPACE = 'connector';
export const isConnectorField = (field: string) => vaultFieldNamespace(field) === CONNECTOR_NAMESPACE;

/** DID is one reversible base64url segment, so colons never obscure the slot. */
export function connectorCredentialField(provider: string, holderDid: string, slot: string, generation: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(provider)
    || !/^did:[a-z0-9]+:[\x21-\x7e]+$/.test(holderDid)
    || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(slot) || !SEGMENT.test(generation)) {
    throw new Error('Invalid connector credential metadata');
  }
  const holder = btoa(holderDid).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  return `${CONNECTOR_NAMESPACE}:${provider}:${holder}:${slot}:${generation}`;
}

export function parseConnectorCredentialField(field: string) {
  const parsed = parseVaultFieldName(field);
  if (!parsed.ok || parsed.value.namespace !== CONNECTOR_NAMESPACE) return null;
  const parts = parsed.value.name.split(SEPARATOR);
  if (parts.length !== 4) return null;
  const [provider, encoded, slot, generation] = parts;
  try {
    const holderDid = atob(encoded.replaceAll('-', '+').replaceAll('_', '/'));
    if (connectorCredentialField(provider, holderDid, slot, generation) !== field) return null;
    return { provider, holderDid, slot, generation };
  } catch { return null; }
}

/** A field binding is an integrity check, never a substitute for row ownership/provenance. */
export function isConnectorCredentialField(field: string, provider: string, holderDid: string, slot = 'primary') {
  const parsed = parseConnectorCredentialField(field);
  return parsed?.provider === provider && parsed.holderDid === holderDid && parsed.slot === slot;
}
/** Instance agent seeds never leave the kernel through generic vault routes. */
export const AGENT_KEY_NAMESPACE = 'agent-key';
/** Owner-box enrollment keys have only a claim-bound, box-encrypted release. */
export const TAILNET_KEY_NAMESPACE = 'box-tailnet-key';

export function isTailnetKeyField(field: string): boolean {
  return vaultFieldNamespace(field) === TAILNET_KEY_NAMESPACE;
}

export function isAgentKeyField(field: string): boolean {
  return vaultFieldNamespace(field) === AGENT_KEY_NAMESPACE;
}

export function isExternalMcpField(field: string): boolean {
  return vaultFieldNamespace(field) === EXTERNAL_MCP_NAMESPACE;
}

/** The immutable proposal prefix keeps deployment credentials off generic fetch. */
export function isDeploymentReadImportedKeyField(field: string): boolean {
  const parsed = parseVaultFieldName(field);
  return parsed.ok && parsed.value.namespace === IMPORTED_KEY_NAMESPACE && parsed.value.name.startsWith('deployimport_');
}

export function isBankDetailsField(field: string): boolean {
  return vaultFieldNamespace(field) === BANK_DETAILS_NAMESPACE;
}

export function isSshCaField(field: string): boolean {
  return vaultFieldNamespace(field) === SSH_CA_NAMESPACE;
}

/** Fields whose plaintext and lifecycle belong exclusively to an in-process rail. */
export function isPrivateCustodyField(field: string): boolean {
  return isGroupKeyField(field) || isSshCaField(field) || isBankDetailsField(field)
    || isExternalMcpField(field) || isConnectorField(field)
    || isAgentKeyField(field) || isTailnetKeyField(field);
}

export function isGroupKeyField(field: string): boolean {
  return vaultFieldNamespace(field) === GROUP_KEY_NAMESPACE;
}

export function isImportedKeyField(field: string): boolean {
  return vaultFieldNamespace(field) === IMPORTED_KEY_NAMESPACE;
}

/** Immutable Cloudflare imports stay private even if a grant purpose is relabeled. */
export function isCloudflareImportedKeyField(field: string): boolean {
  const parsed = parseVaultFieldName(field);
  return parsed.ok && parsed.value.namespace === IMPORTED_KEY_NAMESPACE && parsed.value.name.startsWith('cfimport_');
}

/** Human-readable rule, for UI hints and 400 messages. */
export const VAULT_FIELD_NAME_RULE =
  'letters, digits, and . _ - only, optionally namespaced as <namespace>:<name> with no empty parts (e.g. GH_TOKEN, github-org-provisioning, internal-secret:<purpose>)';

export interface ParsedVaultFieldName {
  /** The trimmed field name — the exact string to store, look up, or sign. */
  field: string;
  /** Text before the first `:`, or `null` for a bare (un-namespaced) field. */
  namespace: string | null;
  /** Text after the first `:` (may contain further colons), or the whole field when bare. */
  name: string;
}

/** Pending operator input is private to the countersigned app-secret rail. */
export function isAppSecretStagingField(field: string): boolean {
  const parsed = parseVaultFieldName(field);
  return parsed.ok && parsed.value.namespace === INTERNAL_SECRET_NAMESPACE && parsed.value.name.startsWith('app-self:staging:');
}

export type VaultFieldNameParse =
  | { ok: true; value: ParsedVaultFieldName }
  | { ok: false; reason: 'required' | 'invalid'; message: string };

/**
 * Parse an untrusted value (request body / route param / form input) into a
 * vault field name. Pure — no side effects, no case folding.
 */
export function parseVaultFieldName(input: unknown): VaultFieldNameParse {
  if (typeof input !== 'string' || input.trim().length === 0) {
    return { ok: false, reason: 'required', message: 'field is required' };
  }
  const field = input.trim();
  const segments = field.split(SEPARATOR);
  if (!segments.every((segment) => SEGMENT.test(segment))) {
    return { ok: false, reason: 'invalid', message: `field is not a valid vault field name: ${VAULT_FIELD_NAME_RULE}` };
  }
  const [first, ...rest] = segments;
  return rest.length === 0
    ? { ok: true, value: { field, namespace: null, name: first } }
    : { ok: true, value: { field, namespace: first, name: rest.join(SEPARATOR) } };
}

/** True when `field` parses under the grammar. */
export function isValidVaultFieldName(field: unknown): boolean {
  return parseVaultFieldName(field).ok;
}

/** The namespace of `field`, or `null` when it is bare or does not parse. */
export function vaultFieldNamespace(field: string): string | null {
  const parsed = parseVaultFieldName(field);
  return parsed.ok ? parsed.value.namespace : null;
}

/** Legacy ENV_STYLE token (`GH_TOKEN`): upper-case letters, digits, underscores. */
const ENV_STYLE = /^[A-Z\d_]+$/;

/** True for a bare (un-namespaced) legacy ENV_STYLE field such as `GH_TOKEN`. */
export function isEnvStyleFieldName(field: string): boolean {
  const parsed = parseVaultFieldName(field);
  return parsed.ok && parsed.value.namespace === null && ENV_STYLE.test(parsed.value.name);
}

/** True when `field` is an `internal-secret:*` field (#2446 — rotation routes these specially). */
export function isInternalSecretField(field: string): boolean {
  return vaultFieldNamespace(field) === INTERNAL_SECRET_NAMESPACE;
}

/** App self-secrets have no plaintext operator/legacy HTTP surface (#2799). */
export function isAppSelfSecretField(field: string): boolean {
  const parsed = parseVaultFieldName(field);
  return parsed.ok && parsed.value.namespace === INTERNAL_SECRET_NAMESPACE && parsed.value.name.startsWith('app-self:');
}

/** True when `field` is a `vault-minted-key:*` field (#2242). */
export function isMintedKeyField(field: string): boolean {
  return vaultFieldNamespace(field) === MINTED_KEY_NAMESPACE;
}
