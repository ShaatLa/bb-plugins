import { z } from "zod";

/** Which Oracle a question is for: the decision Oracle, or the UI Oracle of mockup checks and interface decisions. */
export type OracleAudience = "decision" | "ui";
/** The author label of each Oracle's answer; both are reserved. */
export const ORACLE_NAMES = { decision: "Oracle", ui: "UI Oracle" } as const;
export const isOracleName = (name: string | null | undefined): boolean => name === ORACLE_NAMES.decision || name === ORACLE_NAMES.ui;

/** One Oracle session for the whole project, or one that Work Board starts for each card. */
export const oracleSessionTypeSchema = z.enum(["permanent", "card"]);
export type OracleSessionType = z.infer<typeof oracleSessionTypeSchema>;
export const oracleReasoningSchema = z.enum(["medium", "high", "xhigh"]);
export type OracleReasoning = z.infer<typeof oracleReasoningSchema>;

/** The values the per-card type adds, each written on its own. The tier is a Spawn Gate model tier of the linked project. */
export const ORACLE_CARD_SETTINGS = {
  sessionType: oracleSessionTypeSchema,
  cardProject: z.string().regex(/^proj_[A-Za-z0-9_-]+$/).nullable(),
  tier: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  reasoning: oracleReasoningSchema,
} as const;
export type OracleCardSetting = keyof typeof ORACLE_CARD_SETTINGS;
export type OracleSettingName = "enabled" | "mode" | "thread" | "project" | OracleCardSetting;
const DECISION_KEYS = { mode: "oracleMode", thread: "oracleThread", project: "oracleProject", sessionType: "oracleSessionType", cardProject: "oracleCardProject", tier: "oracleTier", reasoning: "oracleReasoning" } as const;
/** The `config get` / `config set` name of each setting of each Oracle; only the UI Oracle is turned on and off. */
export const ORACLE_CONFIG_KEYS = {
  decision: DECISION_KEYS,
  ui: { enabled: "uiOracleEnabled", mode: "uiOracleMode", thread: "uiOracleThread", project: "uiOracleProject", sessionType: "uiOracleSessionType", cardProject: "uiOracleCardProject", tier: "uiOracleTier", reasoning: "uiOracleReasoning" },
} as const;
/** Which Oracle and which of its values a config key names. */
export function oracleSettingOf(key: string): { audience: OracleAudience; setting: OracleSettingName } | undefined {
  for (const audience of ["decision", "ui"] as const) {
    const found = Object.entries(ORACLE_CONFIG_KEYS[audience]).find(([, name]) => name === key);
    if (found) return { audience, setting: found[0] as OracleSettingName };
  }
  return undefined;
}
