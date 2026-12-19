import coverage from './cost-coverage.json';

interface CoverageReport {
  status: string;
  principalDid: string | null;
  auditedAt: string;
  evidence: string | null;
  dependencies: { issue: number; mergedAt: string | null }[];
}

/** Reviewed evidence is scoped to one public principal, never a caller's session. */
export function coverageAllowsPublication(
  did: string,
  enabled = process.env.USAGE_COST_TO_DATE_ENABLED,
  report: CoverageReport = coverage,
): boolean {
  const auditedAt = Date.parse(report.auditedAt);
  return enabled === 'true'
    && report.status === 'green'
    && report.principalDid === did
    && Boolean(report.evidence?.startsWith('https://'))
    && Number.isFinite(auditedAt)
    && [3133, 3134, 3135, 3136].every(issue => report.dependencies.some(dependency =>
      dependency.issue === issue
      && dependency.mergedAt !== null
      && Date.parse(dependency.mergedAt) <= auditedAt));
}
