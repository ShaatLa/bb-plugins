import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import type { ExperimentAssignment } from "./experiment";
import { isProcessPath } from "./process-source";
import { StartRefusal } from "./refusal";
import { boardError, cardKey, readCard } from "./work-board";
import { resolveTier, tierName, type ModelTiers } from "./tiers";

export const roleName = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "Use a one-word role of lowercase letters, digits and hyphens");
const providerId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,99}$/);
const permissionMode = z.enum(["accept-edits", "auto", "full"]);
const pattern = z.string().min(1).max(500).refine(source => { try { new RegExp(source, "i"); return true; } catch { return false; } }, "Use a valid JavaScript regular expression");
const role = z.object({
  worktree: z.boolean().optional(),
  tiers: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,31}(?::[a-z0-9_-]{1,32})?$/, "Use <tier> or <tier>:<effort>")).max(64).optional(),
  aboveTiers: z.array(tierName).max(64).optional(),
  grants: z.string().max(2_000).optional(),
  requiredSections: z.array(z.string().trim().min(1).max(200)).max(16).optional(),
}).strict();
const frontMatter = z.object({
  version: z.literal(1),
  requireCardParentRole: z.boolean().optional(),
  title: z.string().min(1).max(500),
  roleFile: z.string().min(1).max(500).optional(),
  parentNotifications: z.enum(["auto", "stuck", "off"]).optional(),
  roles: z.record(z.union([z.literal("*"), roleName]), role).optional(),
  providers: z.record(providerId, z.object({ roles: z.array(roleName).max(64).optional(), permissionMode: permissionMode.optional() }).strict()).optional(),
  taskRoles: z.array(z.object({ pattern, role: roleName }).strict()).max(16).optional(),
  quotaLimits: z.unknown().optional(),
}).strict();
// Own keys only: a role or provider may be named like an Object.prototype member.
const own = <T>(record: Record<string, T> | undefined, key: string) => record && Object.hasOwn(record, key) ? record[key] : undefined;

const placeholders = new Set(["card", "role", "tier", "Tier", "tierLevel", "effort", "parent", "task", "consumers", "boundary", "reason", "dependencies", "roleFile", "processRoot", "roleGrants"]);
const optional = new Set(["consumers", "boundary", "reason", "roleFile", "roleGrants"]);
const grantPlaceholders = new Set(["card", "role", "parent", "processRoot", "roleFile"]);
// Any identifier-shaped name is a placeholder, so a misspelt one is refused rather than left literal.
const token = /\{\{|\}\}|\{([A-Za-z_][A-Za-z0-9_-]*)\}/g;

export function parseTemplate(text: string, path: string) {
  const invalid = (what: string) => new StartRefusal("invalid_template", `${path}: ${what}`);
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (lines[0]?.trim() !== "---" || end < 0) throw invalid("start with a --- line, JSON front matter and another --- line, then the brief template");
  let json: unknown;
  try { json = JSON.parse(lines.slice(1, end).join("\n")); } catch (error) { throw invalid(`the front matter is not JSON (${(error as Error).message})`); }
  const parsed = frontMatter.safeParse(json);
  if (!parsed.success) throw invalid(parsed.error.issues.map(issue => `${issue.path.join(".") || "front matter"}: ${issue.message}`).join("; "));
  for (const [role, { grants }] of Object.entries(parsed.data.roles ?? {})) {
    if (grants === undefined) continue;
    if (role === "*") throw invalid('roles.*.grants: grants require an exact role');
    const unknown = [...grants.matchAll(token)].find(([, name]) => name && !grantPlaceholders.has(name));
    if (unknown) throw invalid(`roles.${role}.grants: unknown placeholder ${unknown[0]}; write {{ and }} for literal braces`);
  }
  const body = lines.slice(end + 1).join("\n");
  for (const [field, template] of [["title", parsed.data.title], ["template", body]]) {
    const names = [...template.matchAll(token)].map(match => match[1]);
    if (field === "title" && names.includes("roleGrants")) throw invalid("{roleGrants} is only allowed in the brief body");
    const unknown = names.find(name => name && !placeholders.has(name));
    if (unknown) throw invalid(`unknown placeholder {${unknown}} in the ${field}; write {{ and }} for literal braces`);
  }
  if (!body.trim()) throw invalid("the brief template after the front matter is empty");
  return { rules: parsed.data, body };
}

const fill = (template: string, values: Record<string, string>) =>
  template.replace(token, (match, name?: string) => match === "{{" ? "{" : match === "}}" ? "}" : values[name!]);

const titleTaskLimit = 48;
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const titleTrail = /[\s,;:\u2014\u2013-]+$/;

/**
 * The `{task}` part of a title: the first line of `--task` without a leading repeat of this launch's own card key and
 * role, cut to whole words within `titleTaskLimit` characters. The full `--task` stays in the brief.
 */
export function shortTaskTitle(line: string, keys: string[], role: string) {
  // Trailing whitespace stays until the prefix is matched, so a separator such as " - " at the end of the line still counts.
  let text = line.replace(/\s+/g, " ").trimStart();
  const key = [...new Set(keys)].filter(Boolean).map(escapeRegExp).join("|");
  if (key && role) {
    const part = escapeRegExp(role);
    const separator = String.raw`(?:\s*[:\u2014\u2013]\s*|\s+-\s+|\s*$)`;
    text = text.replace(new RegExp(`^(?:${part} (?:${key})|(?:${key}) ${part}|(?:${key}))${separator}`, "i"), "");
  }
  text = text.trim();
  const chars = [...text];
  if (chars.length <= titleTaskLimit) return text;
  const room = titleTaskLimit - 1;
  let end = 0;
  for (const word of text.matchAll(/\S+/g)) {
    if ([...text.slice(0, word.index + word[0].length)].length > room) break;
    end = word.index + word[0].length;
  }
  const head = end ? text.slice(0, end) : chars.slice(0, room).join("");
  return head.replace(titleTrail, "") + "\u2026";
}

/** One pass, so argument text is never expanded again; a block with an empty optional placeholder is dropped. */
export function renderBrief(body: string, values: Record<string, string>) {
  const blocks = body.split(/\n[ \t]*\n/).filter(block => ![...block.matchAll(token)].some(([, name]) => name && optional.has(name) && !values[name]));
  return `${fill(blocks.join("\n\n"), values).trim()}\n`;
}

/** Headings that are absent or have no content. `#` headings match the whole line; labels match the line or a prefix followed by whitespace. */
export function missingSections(description: string, headings: string[]) {
  const lines = description.split(/\r?\n/).map(line => line.trim());
  const matches = (line: string, heading: string) => line === heading || (!heading.startsWith("#") && line.startsWith(heading) && /\s/.test(line[heading.length]));
  const boundary = (line: string) => /^#{1,6}\s/.test(line) || headings.some(heading => matches(line, heading));
  return headings.filter(heading => !lines.some((line, index) => {
    if (!matches(line, heading)) return false;
    if (!heading.startsWith("#") && line.slice(heading.length).trim()) return true;
    for (const next of lines.slice(index + 1)) {
      if (boundary(next)) return false;
      if (next) return true;
    }
    return false;
  }));
}

const usage = "Pass --card KEY --role ROLE --tier TIER --effort LEVEL --task TEXT, each once, and optionally --brief-file, --consumers, --boundary, --reason, --environment or --new-environment worktree [--base-branch], --permission-mode, --plan-part.";
const argumentsError = (message = usage) => new StartRefusal("invalid_arguments", message);
function readArguments(args: string[]) {
  const names = ["card", "role", "tier", "effort", "task", "brief-file", "consumers", "boundary", "reason", "environment", "new-environment", "base-branch", "permission-mode", "plan-part", "model", "provider"] as const;
  let values: Partial<Record<typeof names[number], string[]>>;
  try {
    ({ values } = parseArgs({ args, strict: true, allowPositionals: false, options: Object.fromEntries(names.map(name => [name, { type: "string", multiple: true }])) }) as { values: typeof values });
  } catch { throw argumentsError(); }
  if (values.model) throw argumentsError("Pass --tier <tier> instead of --model: the project's tiers choose the model.");
  if (values.provider) throw argumentsError("Omit --provider: the tier sets the provider.");
  const one = (name: typeof names[number], required = false) => {
    const list = values[name];
    if (list && (list.length !== 1 || !list[0].trim())) throw argumentsError();
    if (required && !list) throw argumentsError();
    return list?.[0];
  };
  const planPart = one("plan-part");
  if (planPart !== undefined && (planPart.trim().length > 500 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(planPart))) {
    throw argumentsError("Pass --plan-part as a section heading or path of at most 500 characters on one line.");
  }
  const read = {
    planPart: planPart?.trim(),
    card: one("card"), role: one("role", true)!, tier: one("tier", true)!, effort: one("effort", true)!, task: one("task", true)!,
    briefFile: one("brief-file"), consumers: one("consumers") ?? "", boundary: one("boundary") ?? "", reason: one("reason")?.trim() ?? "",
    environment: one("environment"), newEnvironment: one("new-environment"), baseBranch: one("base-branch"), permissionMode: one("permission-mode"),
  };
  if ((!read.card && (read.role !== "manager" || read.planPart)) || (read.card && !cardKey.safeParse(read.card).success) || !roleName.safeParse(read.role).success || !tierName.safeParse(read.tier).success
    || !/^[a-z0-9_-]{1,32}$/.test(read.effort) || (read.newEnvironment !== undefined && read.newEnvironment !== "worktree")
    || (read.permissionMode !== undefined && !permissionMode.safeParse(read.permissionMode).success)) throw argumentsError();
  return read;
}

async function readBriefFile(path: string) {
  if (!isAbsolute(path)) throw new StartRefusal("invalid_brief_path", "--brief-file must be an absolute path on the bb server.");
  const unreadable = (reason: string) => new StartRefusal("unreadable_brief", `Cannot read --brief-file: ${reason}. Use a UTF-8 file of at most 100 KB.`);
  try {
    const file = await open(path);
    try {
      if (!(await file.stat()).isFile()) throw unreadable("not a regular file");
      const { bytesRead, buffer } = await file.read({ buffer: Buffer.alloc(102_401) });
      if (bytesRead > 102_400) throw unreadable("larger than 100 KB");
      return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead));
    } finally { await file.close(); }
  } catch (error) {
    if (error instanceof StartRefusal) throw error;
    throw unreadable(error instanceof TypeError ? "not UTF-8" : (error as NodeJS.ErrnoException).code ?? String(error));
  }
}

const planHead = z.object({ state: z.string(), version: z.number().int().positive(), approvedVersion: z.number().int().positive().nullable() });
export function armForCard(id: string): ExperimentAssignment["arm"] {
  return createHash("sha256").update(id).digest()[0] % 2 === 0 ? "A" : "B";
}

export function approvedVersion(raw: unknown) {
  const { data: plan } = planHead.safeParse(raw);
  return plan?.state === "approved" && plan.version === plan.approvedVersion ? plan.version : undefined;
}

const planSection = z.object({ requested: z.object({ version: z.number().int() }), section: z.string(), body: z.string() });
export async function referenceForPart(context: Pick<CardContext, "showPlanPart">, card: string, version: number | undefined, part: string) {
  if (version === undefined) throw new StartRefusal("plan_not_approved", card + " needs a current approved plan before you can select a plan part.");
  const unavailable = new StartRefusal("plan_unavailable", "Work Board could not verify the selected plan version and section. Check the plan and retry.");
  if (!context.showPlanPart) throw unavailable;
  let json: unknown;
  try { json = JSON.parse(await context.showPlanPart(card, version, part)); } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    throw unavailable;
  }
  const failure = boardError.safeParse(json);
  if (failure.success && failure.data.error.code === "section_not_found") {
    throw new StartRefusal("plan_part_not_found", card + " has no matching section in the approved version. Check the --plan-part heading or path.");
  }
  const section = planSection.safeParse(json);
  if (!section.success || section.data.requested.version !== version || section.data.section !== part) throw unavailable;
  const option = part.startsWith("-") ? "--section=" : "--section ";
  const quoted = "'" + part.replaceAll("'", "'\\''") + "'";
  return "## Approved plan part\nRead this approved plan section before starting:\n    bb work-board plan show " +
    card + " --version " + version + " " + option + quoted;
}

export type CardContext = {
  args: string[]; projectId: string; parentThreadId: string; tiers: ModelTiers; templateFile: string; processRoot: string;
  readTemplate: (path: string) => Promise<string>;
  processFileExists: (path: string) => Promise<boolean>;
  showCard: (key: string) => Promise<string>;
  checkCard?: (card: ReturnType<typeof readCard>, role: string, requireCardParentRole: boolean) => Promise<void>;
  showPlanPart?: (key: string, version: number, part: string) => Promise<string>;
  planPartExperimentRole?: string;
  onAssignment?: (assignment: ExperimentAssignment) => void;
};

/** Builds the same v1 output a Script builder prints, from a card, the arguments, the tiers and the project's template. */
export async function buildFromCard(context: CardContext) {
  const args = readArguments(context.args);
  const text = await context.readTemplate(context.templateFile).catch((error: unknown) => {
    throw new StartRefusal("invalid_template", `${context.templateFile}: ${(error as Error).message}`);
  });
  const { rules, body } = parseTemplate(text, context.templateFile);
  const lookup = async () => readCard(await context.showCard(args.card!), args.card!, context.projectId);
  let earlyCard: { card: Awaited<ReturnType<typeof lookup>> } | { error: unknown } | undefined;
  let arm: ExperimentAssignment["arm"] | undefined;
  if (args.card && args.role === context.planPartExperimentRole) {
    earlyCard = await lookup().then(card => ({ card }), (error: unknown) => ({ error }));
    if ("card" in earlyCard && earlyCard.card.task.id && approvedVersion(earlyCard.card.plan) !== undefined) {
      arm = armForCard(earlyCard.card.task.id);
      context.onAssignment?.({ arm, card: earlyCard.card.task.key, planPartRequested: args.planPart !== undefined });
    }
  }
  const treatment = arm === "B" && args.planPart !== undefined;
  const roleRules = { ...own(rules.roles, "*"), ...own(rules.roles, args.role) };
  const { providerId } = resolveTier(context.tiers, args.tier);
  if (roleRules.tiers && !roleRules.tiers.includes(args.tier) && !roleRules.tiers.includes(`${args.tier}:${args.effort}`)) {
    throw new StartRefusal("tier_not_allowed", `A ${args.role} may start only: ${roleRules.tiers.map(item => item.replace(":", " ")).join(", ")}.`);
  }
  const above = roleRules.aboveTiers?.includes(args.tier) ?? false;
  if (above && !args.reason) throw new StartRefusal("reason_required", `${args.tier} is above the default tier for a ${args.role}. Pass --reason "<why>"; it is recorded in the brief.`);
  const provider = own(rules.providers, providerId);
  if (provider?.roles && !provider.roles.includes(args.role)) {
    throw new StartRefusal("provider_not_allowed", `${args.tier} runs on ${providerId}, which starts only: ${provider.roles.join(", ")}.`);
  }
  if (provider?.permissionMode && args.permissionMode && args.permissionMode !== provider.permissionMode) {
    throw new StartRefusal("invalid_permission_mode", `${providerId} runs only in ${provider.permissionMode} permission mode. Omit --permission-mode or pass ${provider.permissionMode}.`);
  }
  if (roleRules.worktree && args.environment) throw new StartRefusal("role_needs_worktree", `A ${args.role} needs its own managed worktree. Omit --environment.`);
  const worktree = args.newEnvironment !== undefined || roleRules.worktree === true;
  if ((args.environment && args.newEnvironment) || (args.baseBranch && !worktree)) {
    throw new StartRefusal("invalid_environment", "Pass either --environment or --new-environment worktree; --base-branch needs --new-environment worktree.");
  }
  const task = args.briefFile && !treatment ? await readBriefFile(args.briefFile) : args.task;
  const required = rules.taskRoles?.find(rule => rule.role !== args.role && new RegExp(rule.pattern, "i").test(`${args.task}\n${task}`));
  if (required) throw new StartRefusal("role_required", `This task needs --role ${required.role}. Replace --role and start again.`);
  const rolePath = rules.roleFile?.replaceAll("{role}", args.role);
  const roleFile = rolePath && isProcessPath(rolePath) && await context.processFileExists(rolePath) ? join(context.processRoot, rolePath) : "";
  if (!args.card) {
    const brief = [args.task.trim(), args.briefFile && task.trim(), roleFile && `Role file: ${roleFile}`, args.consumers && `Consumers: ${args.consumers}`, args.boundary && `Boundary: ${args.boundary}`, args.reason && `Reason: ${args.reason}`].filter(Boolean).join("\n\n") + "\n";
    const permission = args.permissionMode ?? provider?.permissionMode;
    return { missingRoleGrants: undefined, rolePath: roleFile ? rolePath : undefined, managerSuccessor: true as const, build: {
      version: 1 as const, brief, providerPolicy: { eligible: [{ providerId, tier: args.tier }] },
      spawn: { parentThreadId: context.parentThreadId, tier: args.tier, reasoningLevel: args.effort, parentNotifications: rules.parentNotifications ?? "stuck", title: "Project manager",
        ...(permission ? { permissionMode: permission } : {}),
        ...(args.environment ? { environment: { type: "reuse" as const, environmentId: args.environment } } : worktree ? { environment: { type: "host" as const, workspace: { type: "managed-worktree" as const, baseBranch: args.baseBranch ? { kind: "named" as const, name: args.baseBranch } : { kind: "default" as const } } } } : {}) },
    } };
  }
  if (earlyCard && "error" in earlyCard) throw earlyCard.error;
  const card = earlyCard ? earlyCard.card : await lookup();
  await context.checkCard?.(card, args.role, rules.requireCardParentRole === true);
  const version = approvedVersion(card.plan);
  const reference = args.planPart === undefined ? undefined
    : await referenceForPart(context, card.task.key, version, args.planPart);
  const planTask = treatment && reference ? reference + "\n\n## Routing\n" + args.task.trim() : undefined;
  const missing = missingSections(card.task.description ?? "", roleRules.requiredSections ?? []);
  if (missing.length) throw new StartRefusal("missing_sections", `${args.card} lacks sections a ${args.role} needs: ${missing.join(", ")}. Add them to the card description, then start again.`);
  const blockers = card.dependencies.blockedBy;
  const values: Record<string, string> = {
    card: args.card, role: args.role, tier: args.tier, Tier: args.tier[0].toUpperCase() + args.tier.slice(1), tierLevel: above ? "above" : "default",
    effort: args.effort, parent: context.parentThreadId, task: planTask ?? task,
    consumers: treatment ? "" : args.consumers, boundary: treatment ? "" : args.boundary, reason: treatment ? "" : args.reason,
    // shortcut: Done is the status id "done"; read the project's done role if a project renames it.
    dependencies: blockers.length ? blockers.map(item => `- ${item.key}: ${item.status}${item.status === "done" ? "" : " (not done: this work waits on it)"}`).join("\n") : "none",
    roleFile, processRoot: context.processRoot,
  };
  const grants = own(rules.roles, args.role)?.grants;
  values.roleGrants = grants?.trim() ? fill(grants, values) : "";
  const missingRoleGrants = !grants?.trim() && [...body.matchAll(token)].some(([, name]) => name === "roleGrants")
    ? { card: card.task.key, role: args.role, tier: args.tier } : undefined;
  const titleTask = shortTaskTitle(args.task.split(/\r?\n/, 1)[0], [args.card, card.task.key], args.role);
  let title = fill(rules.title, { ...values, task: titleTask }).replace(/\s+/g, " ").trim();
  if (!titleTask && /:\s*\{task\}\s*$/.test(rules.title)) title = title.replace(/\s*:$/, "");
  title = title.slice(0, 200);
  const rendered = renderBrief(body, values);
  const extra = planTask ?? reference;
  const brief = arm !== "A" && extra && !rendered.includes(extra)
    ? rendered.trimEnd() + "\n\n" + extra + "\n"
    : rendered;
  const permission = args.permissionMode ?? provider?.permissionMode;
  return {
    missingRoleGrants,
    rolePath: roleFile ? rolePath : undefined,
    build: {
      version: 1 as const,
      brief,
      providerPolicy: { eligible: [{ providerId, tier: args.tier }] },
      spawn: {
        parentThreadId: context.parentThreadId, tier: args.tier, reasoningLevel: args.effort, parentNotifications: rules.parentNotifications ?? "stuck",
        ...(title ? { title } : {}), ...(permission ? { permissionMode: permission } : {}),
        ...(args.environment ? { environment: { type: "reuse", environmentId: args.environment } }
          : worktree ? { environment: { type: "host", workspace: { type: "managed-worktree", baseBranch: args.baseBranch ? { kind: "named", name: args.baseBranch } : { kind: "default" } } } } : {}),
      },
    },
  };
}
