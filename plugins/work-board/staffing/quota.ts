import type { QuotaObservation } from "../shared/staffing";

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const PROVIDER = /^[a-z0-9][a-z0-9_-]{0,99}$/;
const rec = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const str = (value: unknown, max: number) => (typeof value === "string" ? value.slice(0, max) : "");
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/**
 * The one shape a limits reading is stored and exported in, whatever produced it: strings cut to their bound, an account whose provider id is not a
 * valid id dropped, a non-finite number a null, and a failed read a bare flag, never the error text. Total: it never throws.
 */
export function normalizeQuota(raw: unknown, fallbackAt: string): QuotaObservation {
  const value = rec(raw);
  const observedAt = typeof value.observedAt === "string" && ISO.test(value.observedAt) ? value.observedAt : fallbackAt;
  if (value.source !== "tokenomos") return { unavailable: true, observedAt };
  const figures = rec(value.figures);
  const out: Record<string, unknown> = {};
  if (Array.isArray(figures.accounts)) {
    out.accounts = figures.accounts.slice(0, 8).map(rec).filter((account) => typeof account.providerId === "string" && PROVIDER.test(account.providerId)).map((account) => ({
      providerId: account.providerId, status: str(account.status, 100), stale: account.stale === true,
      windows: (Array.isArray(account.windows) ? account.windows : []).slice(0, 6).map(rec).filter((window) => num(window.usedPercent) !== null).map((window) => ({
        id: str(window.id, 100), kind: str(window.kind, 100), usedPercent: num(window.usedPercent), elapsedShare: num(window.elapsedShare), pace: num(window.pace),
        forecastPercent: num(window.forecastPercent), room: typeof window.room === "boolean" ? window.room : null,
      })),
    }));
  }
  if (figures.paceUnavailable) out.paceUnavailable = true;
  if ("heavyShare" in figures) out.heavyShare = num(figures.heavyShare);
  if ("heavyTarget" in figures) out.heavyTarget = num(figures.heavyTarget);
  if (figures.heavyUnavailable) out.heavyUnavailable = true;
  return { source: "tokenomos", observedAt, figures: out };
}
