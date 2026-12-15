/** Provider usage-window scope values (model families), independent of the strength table. Pure: safe to import anywhere. */
export const providerScopes = new Map([
  ['claude-code', ['haiku', 'sonnet', 'opus', 'fable']],
  ['codex', ['luna', 'terra', 'sol', 'astra']],
  ['antigravity', ['carbon', 'hydrogen', 'neon', 'argon']],
]);

/**
 * The family a model id names for its provider: the one family word among the id's words. An id that names none (or
 * several) is not recognized, and the caller's own family is all there is.
 */
export function canonicalFamily(providerId: string, modelId: string): string | undefined {
  const families = providerScopes.get(providerId);
  if (!families) return undefined;
  const found = new Set(modelId.toLowerCase().split(/[^a-z0-9]+/).filter(word => families.includes(word)));
  return found.size === 1 ? [...found][0] : undefined;
}

/** The family to measure a candidate by: the model's own when recognized, else the caller's; `conflict` when they disagree. */
export function effectiveFamily(providerId: string, modelId: string, familyKey?: string): { family: string | undefined; conflict: boolean } {
  const canonical = canonicalFamily(providerId, modelId);
  const given = familyKey?.toLowerCase();
  return { family: canonical ?? given, conflict: canonical !== undefined && given !== undefined && canonical !== given };
}
