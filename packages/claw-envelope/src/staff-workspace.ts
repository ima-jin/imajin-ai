import type { DelegationGrantRef } from './types';
import type { StaffTemplateSource } from './template-source';

export const STAFF_WORKSPACE_FILES = [
  'AGENTS.md', 'BOOTSTRAP.md', 'HEARTBEAT.md', 'IDENTITY.md',
  'MEMORY.md', 'README.md', 'SOUL.md', 'USER.md',
] as const;

export type StaffTemplateFiles = Readonly<Record<typeof STAFF_WORKSPACE_FILES[number], string>>;

/** Source selection belongs to the caller; this package never fetches or vendors policy. */
export interface StaffWorkspaceInput {
  templates: StaffTemplateFiles;
  name: string;
  role: string;
  timezone: string;
  firstRunAnswered?: boolean;
  source?: StaffTemplateSource;
}

function validateValues(values: Record<string, string>, timezone: string): void {
  for (const value of Object.values(values)) {
    if (typeof value !== 'string' || !value.trim()) throw new Error('Staff workspace values must be non-empty strings');
    assertNoTemplateTokens(value);
  }
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); }
  catch { throw new Error('Invalid staff workspace timezone'); }
}

export const PRINCIPAL_SECTION = '\n<!-- imajin:principal-and-grants -->';

export function assertNoTemplateTokens(content: string): void {
  const opening = content.indexOf('{{');
  if (opening >= 0 && content.indexOf('}}', opening + 2) >= 0) {
    // Do not include template content: inputs may contain private staff context.
    throw new Error('Unresolved workspace template token');
  }
}

/** Documentation only: enforcement always uses live kernel authority, not these files. */
export function principalAndGrants(ownerDid: string, agentDid: string, grants: readonly DelegationGrantRef[]): string {
  const lines = grants.filter(grant => grant.grantId).map(grant =>
    `- \`${grant.capability}\` — grant \`${grant.grantId}\``);
  return `${PRINCIPAL_SECTION}
## Principal & grants

- Owner DID: \`${ownerDid}\`
- Agent DID: \`${agentDid}\`

${lines.join('\n') || '- No live delegated capabilities.'}

This is a snapshot, not authority. The kernel checks live grants on every action.
`;
}

export function renderStaffWorkspace(
  input: StaffWorkspaceInput,
  ownerDid: string,
  agentDid: string,
  grants: readonly DelegationGrantRef[],
): Record<string, string> {
  const values: Record<string, string> = {
    NAME: input.name, ROLE: input.role, TIMEZONE: input.timezone,
    OWNER_DID: ownerDid, AGENT_DID: agentDid,
  };
  validateValues(values, input.timezone);

  const workspace: Record<string, string> = {};
  for (const file of STAFF_WORKSPACE_FILES) {
    const template = input.templates[file];
    if (typeof template !== 'string' || !template.trim()) throw new Error('Staff template set is incomplete');
    if (/\{\{\s*TELEGRAM\s*\}\}/i.test(template)) throw new Error('Telegram is not a staff workspace surface');
    if (file === 'USER.md' && template.includes(PRINCIPAL_SECTION)) throw new Error('USER template must contain only the human section');
    const rendered = template.replace(/\{\{\s*([A-Z_]+)\s*\}\}/g, (token, key: string) => values[key] ?? token);
    assertNoTemplateTokens(rendered);
    if (file !== 'BOOTSTRAP.md' || !input.firstRunAnswered) workspace[file] = rendered;
  }
  workspace['USER.md'] += principalAndGrants(ownerDid, agentDid, grants);
  if (input.source) {
    workspace['WORKSPACE-RECEIPT.json'] = JSON.stringify({
      version: 1, source: input.source, ownerDid, agentDid,
    }, null, 2) + '\n';
  }
  for (const content of Object.values(workspace)) assertNoTemplateTokens(content);
  return workspace;
}
