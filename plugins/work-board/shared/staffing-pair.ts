import { z } from "zod";

export const STAFFING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const staffingPair = z.object({
  strength: z.enum(["simple", "mid", "strong", "top"]),
  effort: z.enum(STAFFING_EFFORTS),
}).strict();
export type StaffingPair = z.infer<typeof staffingPair>;

export type StaffingChoice = string | StaffingPair;
export const choiceLabel = (choice: StaffingChoice) =>
  typeof choice === "string" ? choice : `${choice.strength}/${choice.effort}`;
export const choiceFields = (choice: StaffingChoice) =>
  typeof choice === "string" ? { profile: choice } : { pair: choice };
