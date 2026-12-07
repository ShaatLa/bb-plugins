import { z } from "zod";

export const strength = z.enum(["simple", "mid", "strong", "top"]);
export const requestedEffort = z.enum(["low", "medium", "high", "xhigh", "max"]);

export const heldCodesV2 = z.enum(["above_default_reason_required", "project_active_card_limit",
  "catalog_empty", "catalog_unavailable", "no_eligible_selection", "quota_unavailable",
  "quota_exhausted", "capacity_unavailable"]);
