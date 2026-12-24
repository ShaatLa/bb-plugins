import { z } from "zod";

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
/** The `config get` / `config set` name of each. */
export const ORACLE_CARD_CONFIG_KEYS: Record<OracleCardSetting, string> = { sessionType: "oracleSessionType", cardProject: "oracleCardProject", tier: "oracleTier", reasoning: "oracleReasoning" };
export const ORACLE_CARD_CONFIG_SETTING = Object.fromEntries(Object.entries(ORACLE_CARD_CONFIG_KEYS).map(([setting, key]) => [key, setting])) as Record<string, OracleCardSetting>;
