import { z } from "zod";

export const strength = z.enum(["simple", "mid", "strong", "top"]);
export const requestedEffort = z.enum(["low", "medium", "high", "xhigh", "max"]);
