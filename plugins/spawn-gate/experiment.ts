import { z } from "zod";

export const experimentArm = z.enum(["A", "B"]);
export type ExperimentAssignment = {
  arm: z.infer<typeof experimentArm>;
  card: string;
  planPartRequested: boolean;
};
