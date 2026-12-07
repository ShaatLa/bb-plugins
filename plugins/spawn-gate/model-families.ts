import { requestedEffort } from "./selection-values";
import type { z } from "zod";

export const cloudFamilies = {
  "claude-code": ["haiku", "sonnet", "opus", "fable"],
  codex: ["luna", "terra", "sol", "astra"],
  antigravity: ["carbon", "hydrogen", "neon", "argon"],
} as const;

export const localProvider = "local-models";
export function localModelIdentity(modelId: string) {
  const parts = modelId.split("/");
  if (!parts.length || parts.some(part => !part)) return null;
  const device = parts.length > 2 && parts[0] !== "splash" ? parts[0] : "local";
  const name = parts.at(-1)!.split(":")[0].replace(/-GGUF$/i, "");
  // Read only a complete numeric token immediately after the leading name.
  // Keep size and architecture tokens such as 30B and A3B intact.
  const release = /^([a-z][a-z0-9]*?)[- ]?(\d{1,8}(?:\.\d{1,8}){0,4})(?=-|$)/i.exec(name);
  const familyKey = release ? release[1] + name.slice(release[0].length) : name;
  return { familyKey, device, version: release ? release[2].split(".").map(Number) : [] };
}

type CloudProvider = keyof typeof cloudFamilies;
type Effort = z.infer<typeof requestedEffort>;
const numeric = String.raw`\d{1,8}(?:[.-]\d{1,8}){0,4}`;
const families: Record<CloudProvider, RegExp> = {
  "claude-code": new RegExp(`^claude-(haiku|sonnet|opus|fable)-(${numeric})$`),
  codex: new RegExp(`^gpt-(${numeric})-(luna|terra|sol|astra)$`),
  antigravity: new RegExp(`^gemini-(${numeric})-(carbon|hydrogen|neon|argon)$`),
};

export function cloudFamily(providerId: string, modelId: string) {
  if (!Object.hasOwn(families, providerId)) return null;
  const match = families[providerId as CloudProvider].exec(modelId);
  if (!match) return null;
  const [, familyKey, version] = providerId === "claude-code" ? match : [match[0], match[2], match[1]];
  return { familyKey, version: version.split(/[.-]/).map(Number) };
}

export function compareModelVersion(a: number[], b: number[]) {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

type DiscoveredModel = {
  id: string;
  reasoningDiscovery: "known" | "unknown";
  supportedReasoningEfforts: readonly { reasoningEffort: string }[];
};

export function newestCloudModel<T extends DiscoveredModel>(providerId: string, familyKey: string, models: readonly T[]) {
  const versions = models.flatMap(model => {
    const parsed = cloudFamily(providerId, model.id);
    return parsed?.familyKey === familyKey ? [{ model, version: parsed.version }] : [];
  }).sort((a, b) => compareModelVersion(b.version, a.version));
  const [first, second] = versions;
  if (!first || (second && compareModelVersion(first.version, second.version) === 0)) return null;
  return first.model;
}

export function effortFor(model: DiscoveredModel, requested: Effort): Effort | "none" | null {
  if (model.reasoningDiscovery !== "known") return null;
  const supported = new Set(model.supportedReasoningEfforts.map(item => item.reasoningEffort));
  if (supported.size === 1 && supported.has("none")) return "none";
  for (let index = requestedEffort.options.indexOf(requested); index >= 0; index--) {
    const effort = requestedEffort.options[index];
    if (supported.has(effort)) return effort;
  }
  return null;
}
