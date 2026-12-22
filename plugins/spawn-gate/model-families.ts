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

type CloudProvider = "claude-code" | "codex" | "antigravity";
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
