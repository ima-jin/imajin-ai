/** Shared policy for newly sealed/legacy cards that have not yet been curated. */
export function defaultOfferedModelIds(models: readonly { id: string; family?: string }[]): string[] {
  const families = new Map<string, string>();
  // Numeric comparison chooses the newest alias in a family, independent of API order.
  for (const model of [...models].sort((a, b) => b.id.localeCompare(a.id, 'en', { numeric: true }))) {
    if (/(?:^|[-/])\d{8}(?:$|-)|-\d{4}-\d{2}-\d{2}(?:$|-)/.test(model.id)) continue;
    const family = model.family ?? model.id.replace(/\d+(?:[.-]\d+)*/g, '').replace(/-latest$/, '');
    if (!families.has(family)) families.set(family, model.id);
  }
  return [...families.values()];
}

export function validOfferedModelIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 2000
    && value.every(id => typeof id === 'string' && id.length > 0 && id.length <= 256 && id.trim() === id)
    && new Set(value).size === value.length;
}
