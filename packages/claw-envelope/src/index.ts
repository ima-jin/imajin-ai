export type {
  BrainChoice,
  BrainPlacement,
  BrainVia,
  MemoryEmbeddingChoice,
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
export { validateMemoryEmbeddings } from './memory-embeddings';
export { STAFF_WORKSPACE_FILES, PRINCIPAL_SECTION, assertNoTemplateTokens, principalAndGrants, renderStaffWorkspace } from './staff-workspace';
export type { StaffTemplateFiles, StaffWorkspaceInput } from './staff-workspace';
export {
  WORKSPACE_MANIFEST, MAX_MANIFEST_BYTES, MAX_WORKSPACE_FILE_BYTES, MAX_WORKSPACE_BYTES,
  assertWorkspacePath, parseWorkspaceManifest,
} from './workspace-manifest';
export type { WorkspaceManifest } from './workspace-manifest';
export { validateStaffWorkspaceConfig } from './template-source';
export type { StaffTemplateSource, StaffWorkspaceConfig } from './template-source';
export { renderNanoClaw, groupFolderFor } from './renderers/nanoclaw';
export type { RenderNanoClawOptions } from './renderers/nanoclaw';
export { renderOpenClaw } from './renderers/openclaw';
export type { RenderOpenClawOptions } from './renderers/openclaw';
export { openClawWakeReference, openClawWakePurpose, verifyOpenClawNotifications } from './openclaw-notifications';
