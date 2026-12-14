export type {
  BrainChoice,
  BrainPlacement,
  BrainVia,
  BusRoute,
  ContextEnvelope,
  ContextEnvelopeInput,
  DelegationGrantRef,
  EnvelopeConfig,
  EnvelopeIntent,
  RenderedFile,
  RenderedTree,
  SecretRef,
  WorkspaceFiles,
} from './types';
export { generateEnvelope, validateIntentScopes } from './generate';
export { STAFF_WORKSPACE_FILES, PRINCIPAL_SECTION, assertNoTemplateTokens, principalAndGrants, renderStaffWorkspace } from './staff-workspace';
export type { StaffTemplateFiles, StaffWorkspaceInput } from './staff-workspace';
export { validateStaffWorkspaceConfig } from './template-source';
export type { StaffTemplateSource, StaffWorkspaceConfig } from './template-source';
export { renderNanoClaw, groupFolderFor } from './renderers/nanoclaw';
export type { RenderNanoClawOptions } from './renderers/nanoclaw';
export { renderOpenClaw } from './renderers/openclaw';
export type { RenderOpenClawOptions } from './renderers/openclaw';
