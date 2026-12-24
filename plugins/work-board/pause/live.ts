/**
 * A pause row that still pauses its card: not run out, or a manual one whose awaited event happened and waits for a slot, also past its deadline.
 * Binds one parameter, the time now.
 */
export const livePauseSql = (alias: string) => `(${alias}.until IS NULL OR ${alias}.until>? OR (${alias}.signal='manual' AND ${alias}.cleared_at IS NOT NULL))`;
