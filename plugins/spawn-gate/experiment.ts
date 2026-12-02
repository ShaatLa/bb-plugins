import { createHash } from "node:crypto";
import { z } from "zod";

export const experimentArm = z.enum(["A", "B"]);
export type ExperimentAssignment = {
  arm: z.infer<typeof experimentArm>;
  card: string;
  planPartRequested: boolean;
};

export function armForCard(id: string): ExperimentAssignment["arm"] {
  return createHash("sha256").update(id).digest()[0] % 2 === 0 ? "A" : "B";
}
