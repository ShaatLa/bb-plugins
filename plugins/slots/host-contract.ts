import { z } from "zod";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { dockerUnknownCodes } from "./docker-health.js";
import { presenceHostContract } from "./presence.js";
import { INPUT_CLEANUP_RESULTS } from "./contract.js";

const code = z.enum(dockerUnknownCodes);
/** One machine's raw Docker health: the macOS file table and its old test containers, each with the reason when it is null. */
export const dockerProbeSchema = z.object({
  files: z.object({ used: z.number().int().nonnegative(), limit: z.number().int().positive() }).strict().nullable(),
  filesUnknown: code.nullable(),
  containers: z.array(z.object({ id: z.string().regex(/^[0-9a-f]{64}$/), slot: z.string().max(200).nullable() }).strict()).max(200).nullable(),
  containersUnknown: code.nullable(),
}).strict();
export type DockerProbe = z.infer<typeof dockerProbeSchema>;
/** Methods of Slots' host entry: presence works on its own; dockerHealth reads only the profile's local socket under that machine's home; inputCleanup removes one use's carried input copy under that machine's own staging folder. */
export const slotsHostContract = defineRpcContract({
  ...presenceHostContract,
  dockerHealth: {
    input: z.object({ profile: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), prefix: z.string().regex(/^[A-Za-z0-9_.-]{0,64}$/) }).strict(),
    output: dockerProbeSchema,
  },
  inputCleanup: {
    input: z.object({ useId: z.string().regex(/^use-\d{1,18}$/) }).strict(),
    output: z.object({ result: z.enum(INPUT_CLEANUP_RESULTS) }).strict(),
  },
});
