export interface StaffTemplateSource {
  repo: string;
  path: string;
  commit: string;
  /** Owner's existing GitHub connection, never a token or a personal fallback. */
  connectorRef: string;
}

export interface StaffWorkspaceConfig {
  source: StaffTemplateSource;
  role: string;
  timezone: string;
}

export function validateStaffWorkspaceConfig(value: unknown): StaffWorkspaceConfig {
  if (!value || typeof value !== 'object') throw new Error('Invalid staff workspace configuration');
  const { source, role, timezone } = value as StaffWorkspaceConfig;
  if (!source || typeof source !== 'object'
    || typeof source.repo !== 'string' || !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(source.repo)
    || source.repo.split('/').some(part => part === '.' || part === '..')
    || typeof source.path !== 'string' || source.path.length > 256
    || !/^[a-zA-Z0-9_./-]+$/.test(source.path)
    || source.path.split('/').some(part => !part || part === '.' || part === '..')
    || typeof source.commit !== 'string' || !/^[a-f0-9]{40}$/.test(source.commit)
    || typeof source.connectorRef !== 'string' || !/^github:[a-z0-9][a-z0-9_-]{0,63}$/.test(source.connectorRef)) {
    throw new Error('Staff template requires a repository, safe path, full commit SHA and GitHub connector ref');
  }
  if (typeof role !== 'string' || !role.trim() || role.length > 200
    || typeof timezone !== 'string' || !timezone.trim()) throw new Error('Staff role and timezone are required');
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); }
  catch { throw new Error('Invalid staff workspace timezone'); }
  return { source: { repo: source.repo, path: source.path, commit: source.commit, connectorRef: source.connectorRef }, role, timezone };
}

