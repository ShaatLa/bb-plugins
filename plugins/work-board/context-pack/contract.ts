import { z } from "zod";
import { assertNoSecretsInValue } from "../shared/secret-guard";

const path = z.string().min(1).refine(value => !value.startsWith("/") && !/^[A-Za-z]:/.test(value) && !/[\x00-\x1f\x7f]/.test(value) && !value.includes("\\") && value.split("/").every(part => part !== "" && part !== "." && part !== ".."), "Expected a normalized repository-relative path");
const text = z.string().refine(value => value.trim().length > 0 && value === value.trim(), "Expected nonempty trimmed text");
const consumer = z.object({ path, line: z.number().int().positive().safe() }).strict();
const contract = z.object({ name: text, consumers: z.array(consumer) }).strict();
const file = z.object({ path, mode: z.enum(["change", "read"]), contracts: z.array(contract) }).strict();
export const contextPackSchema = z.object({ scope: z.array(path), files: z.array(file), uiComponents: z.array(text), sources: z.array(text) }).strict().superRefine((pack, ctx) => {
  const unique = (values: string[], label: string) => {
    if (new Set(values).size !== values.length) ctx.addIssue({ code: "custom", message: `Duplicate ${label}` });
  };
  unique(pack.scope, "scope");
  unique(pack.files.map(f => f.path), "file path");
  unique(pack.uiComponents, "UI component");
  unique(pack.sources, "source");
  for (const f of pack.files) {
    unique(f.contracts.map(c => c.name), `contract in ${f.path}`);
    for (const c of f.contracts) unique(c.consumers.map(x => `${x.path}:${x.line}`), `consumer of ${c.name}`);
  }
});
export type ContextPack = z.infer<typeof contextPackSchema>;
export const contextPackVersionSchema = z.object({ version: z.number().int().positive(), createdAt: z.string().min(1), author: z.object({ kind: z.enum(["agent", "person"]), threadId: z.string().nullable(), name: text }).strict(), pack: contextPackSchema }).strict();
export type ContextPackVersion = z.infer<typeof contextPackVersionSchema>;
export const contextPackMetadataSchema = contextPackVersionSchema.omit({ pack: true }).extend({ counts: z.object({ files: z.number().int().nonnegative(), contracts: z.number().int().nonnegative(), consumers: z.number().int().nonnegative(), outsideConsumers: z.number().int().nonnegative() }).strict() }).strict();
export function validatePack(value: unknown): ContextPack {
  const pack = contextPackSchema.parse(value);
  assertNoSecretsInValue(pack, "context pack");
  if (Buffer.byteLength(JSON.stringify(pack), "utf8") > 64 * 1024) throw new Error("Context Pack exceeds the 64 KiB payload limit");
  return pack;
}
export function isOutside(pack: ContextPack, path: string): boolean {
  return pack.scope.length ? !pack.scope.some(prefix => path === prefix || path.startsWith(`${prefix}/`)) : !pack.files.some(file => file.mode === "change" && file.path === path);
}
export function counts(pack: ContextPack) {
  const contracts = pack.files.flatMap(file => file.contracts);
  const consumers = contracts.flatMap(contract => contract.consumers);
  return { files: pack.files.length, contracts: contracts.length, consumers: consumers.length, outsideConsumers: consumers.filter(c => isOutside(pack, c.path)).length };
}
export function briefText(pack: ContextPack): string {
  return ["Context Pack", `Scope: ${pack.scope.join(", ") || "changed files"}`, ...pack.files.flatMap(f => [`${f.mode}: ${f.path}`, ...f.contracts.flatMap(c => [`  ${c.name}`, ...c.consumers.map(x => `    used by ${x.path}:${x.line}${isOutside(pack, x.path) ? " (outside scope)" : ""}`)])]), `UI components: ${pack.uiComponents.join(", ") || "none"}`, `Sources: ${pack.sources.join(", ") || "none"}`].join("\n");
}

/** Semantic changes are counted by file, contract and consumer identity. */
export function diffPacks(before: ContextPack | null, after: ContextPack) {
  if (!before) return null;
  const facts = (pack: ContextPack) => {
    const result = new Map<string, string>();
    for (const file of pack.files) {
      result.set(`file:${file.path}`, file.mode);
      for (const contract of file.contracts) {
        result.set(`contract:${file.path}:${contract.name}`, contract.name);
        for (const consumer of contract.consumers) result.set(`consumer:${file.path}:${contract.name}:${consumer.path}:${consumer.line}`, isOutside(pack, consumer.path) ? "outside" : "inside");
      }
    }
    for (const scope of pack.scope) result.set(`scope:${scope}`, scope);
    for (const component of pack.uiComponents) result.set(`ui:${component}`, component);
    for (const source of pack.sources) result.set(`source:${source}`, source);
    return result;
  };
  const a = facts(before), b = facts(after);
  return { added: [...b.keys()].filter(k => !a.has(k)).length, removed: [...a.keys()].filter(k => !b.has(k)).length, changed: [...b.keys()].filter(k => a.has(k) && a.get(k) !== b.get(k)).length };
}
