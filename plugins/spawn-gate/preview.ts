import { dirname, join, posix } from "node:path";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { readBuilderConfig } from "./builder-config";
import { StartRefusal } from "./refusal";
import { rootText, type RolePartResult, type RulesSource } from "./rules-source";
import { createStart, isExactText, readProcessBlob, wrongModeMessage, type StartPreview } from "./start";
import { cardKey, parentAttachments, readLinkedProjectManager, readLinkedTracker, workBoardBuilderPath } from "./work-board";

const projectId = z.string().regex(/^proj_[a-z0-9]+$/);
const part = z.union([
  // `summary` stands in for the character count of the text.
  z.object({ source: z.string(), text: z.string(), summary: z.string().optional() }).strict(),
  z.object({ note: z.string() }).strict(),
]);
export type Part = z.infer<typeof part>;
const options = z.object({
  cards: z.array(z.object({ key: z.string(), title: z.string() })),
  roles: z.array(z.string()),
  bundledBuilder: z.boolean(),
}).strict();
const result = z.object({
  parent: z.string().nullable(), brief: part, roleFile: part, root: part, skills: part, gate: part,
  refusal: z.object({ message: z.string(), reasonCode: z.string().optional() }).strict().nullable(),
}).strict();
export type PreviewOptions = z.infer<typeof options>;
export type PreviewResult = z.infer<typeof result>;

export const previewContract = defineRpcContract({
  "preview.options": { experimental_description: "List the open cards and the roles that the brief preview offers for a project.", input: z.object({ projectId }).strict(), output: options },
  preview: {
    experimental_description: 'Show what a new session would start with, without minting or starting anything. args is the same argv as start takes, except that in Card mode the preview refuses the --brief-file option, e.g. {"projectId":"proj_example","args":["--card","EXA-1","--role","review"]}.',
    input: z.object({ projectId, args: z.array(z.string().max(100_000)).max(256), parentThreadId: z.string().max(200).optional() }).strict(),
    output: result,
  },
});

const provider = "project-instructions";
const rootStatus = z.object({
  enabled: z.boolean(),
  source: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), rootPath: z.string(), branch: z.string() }),
    z.object({ ok: z.literal(false), reason: z.string() }),
  ]),
  preview: z.string().nullable(),
});
const openCards = z.object({ tasks: z.array(z.object({ key: z.string(), title: z.string() })) });
const taskByKey = z.object({ task: z.object({ id: z.string() }).nullable() });
const roleCatalog = z.object({ values: z.object({ sessionRoles: z.array(z.object({ key: z.string() })) }) });
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

type Rules = { enabled: boolean; rolesEnabled: boolean; method: string; script: string; templateFile: string };
type Parent = { threadId: string; label: string } | { missing: string };

/** The roles the bundled builder can launch; none when its config cannot be read. */
function builderRoles(projectId: string) {
  try { return Object.keys(readBuilderConfig(projectId)?.config.roles ?? {}); } catch { return []; }
}

/** The last value of an option in a launch argv, up to the first `--`. */
function argument(args: string[], name: string) {
  const end = args.indexOf("--");
  const list = end < 0 ? args : args.slice(0, end);
  for (let index = list.length - 1; index >= 0; index--) {
    if (list[index] === name) return list[index + 1];
    if (list[index]!.startsWith(`${name}=`)) return list[index]!.slice(name.length + 1);
  }
}

export function createPreview(bb: BbPluginApi, start: ReturnType<typeof createStart>, policy: (projectId: string) => Rules,
  spawnInstructions: (projectId: string, threadId: string | null) => string | null, ownRules: Pick<RulesSource, "enabled" | "detail" | "skillsRoot">,
  rolePart: (projectId: string, role: string) => RolePartResult | null) {
  const bundled = (rules: Rules) => rules.method === "script" && posix.normalize(rules.script) === workBoardBuilderPath;
  const workBoard = <T>(method: string, input: Record<string, string | number | boolean | string[]>, outputSchema: z.ZodType<T>, signal: AbortSignal) =>
    bb.sdk.plugins.callRpc({ pluginId: "work-board", method, input, outputSchema, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) })
      .then(value => outputSchema.parse(value));

  /** The session a launch of this card would normally come from. */
  async function findParent(id: string, key: string | undefined, leadLaunch: boolean, signal: AbortSignal): Promise<Parent> {
    let failed = false;
    const unread = () => { signal.throwIfAborted(); failed = true; return undefined; };
    if (!leadLaunch && key && cardKey.safeParse(key).success) {
      const lead = await workBoard("getTaskByKey", { taskKey: key }, taskByKey, signal).then(async ({ task }) => task
        ? (await workBoard("listTaskThreads", { taskId: task.id, reconcile: false }, parentAttachments, signal))
          .taskThreads.find(row => row.role === "lead" && !row.historicalLead)
        : undefined).catch(unread);
      if (lead) return { threadId: lead.threadId, label: `current lead of ${key}, ${lead.threadId}` };
    }
    const manager = await readLinkedProjectManager(bb.sdk, id, signal).catch(unread);
    if (manager?.status === "assigned") return { threadId: manager.manager.threadId, label: `project manager, ${manager.manager.threadId}` };
    return { missing: failed ? "Work Board could not name a parent session. Enter a parent session."
      : "This card has no lead and the project has no manager. Enter a parent session." };
  }

  /** The project rules of a session, from the own source. */
  function ownProjectRules(id: string): { root: Part; skills: Part } {
    const { status, detail } = ownRules.detail(id);
    if (!status.ok) {
      return { root: { note: `The rules could not be added: ${status.reason}. The session gets this reason instead.` },
        skills: { note: "No project skills: the root rules problem must be fixed first." } };
    }
    const { selectable, skipped, moreSkipped } = detail.skills!;
    return {
      root: { source: `${status.rootPath} on branch ${status.branch}`, text: rootText(status) },
      skills: {
        source: ownRules.skillsRoot(id)!, summary: `${selectable.length} selected, ${skipped.length + moreSkipped} skipped`,
        text: [...selectable, ...(skipped.length ? [...(selectable.length ? [""] : []), "Skipped:", ...skipped.map(skill => `${skill.name} · ${skill.reason}`),
          ...(moreSkipped ? [`${moreSkipped} more`] : [])] : [])].join("\n"),
      },
    };
  }

  async function projectRules(id: string, signal: AbortSignal): Promise<{ root: Part; skills: Part }> {
    if (ownRules.enabled(id)) return ownProjectRules(id);
    const root = await rootRules(id, signal);
    return { root: root.part, skills: { note: root.on ? "The skills that Project Instructions offers." : "No rules source is on for this project." } };
  }

  /** The text Project Instructions adds to a session: its one-line header, then the root file. */
  async function rootRules(id: string, signal: AbortSignal): Promise<{ part: Part; on: boolean }> {
    const off = { part: { note: "Project Instructions is off for this project, so it adds nothing." }, on: false };
    try {
      const { plugins } = await bb.sdk.plugins.list({ signal });
      if (!plugins.some(plugin => plugin.id === provider && plugin.enabled)) return off;
      const status = rootStatus.parse(await bb.sdk.plugins.callRpc({ pluginId: provider, method: "status.detail",
        input: { projectId: id }, outputSchema: rootStatus, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }));
      if (!status.enabled) return off;
      if (!status.source.ok || status.preview === null) {
        return { on: true, part: { note: `Project Instructions is on, but it could not add the rules: ${status.source.ok ? "the root file cannot be read" : status.source.reason}. The session gets this reason instead.` } };
      }
      const { rootPath, branch } = status.source;
      return { on: true, part: { source: `Project Instructions · ${rootPath} on branch ${branch}`,
        text: rootText({ ok: true, rootPath, rootDir: dirname(rootPath), branch, text: status.preview }) } };
    } catch (error) {
      signal.throwIfAborted();
      return { on: true, part: { note: `The preview could not read Project Instructions: ${message(error)}` } };
    }
  }

  async function roleFile(id: string, rules: Rules, captured: StartPreview, refusal: PreviewResult["refusal"], signal: AbortSignal): Promise<Part> {
    if (rules.rolesEnabled) {
      if (!rules.enabled) return { note: "Not added: Spawn Gate is off for this project." };
      if (!captured.role) {
        if (refusal) return { note: "Not added: the role was not accepted because the launch was refused." };
      } else {
        const part = rolePart(id, captured.role);
        if (part) {
          if (part.ok) return { source: `Added to the session's instructions at the start · ${part.path}`, text: part.fullText };
          const why = part.reason.includes(part.path) ? part.reason : `${part.path}: ${part.reason}`;
          return { note: `Not added: ${why}. The session gets the path and this reason instead.` };
        }
      }
    }
    if (rules.method === "script") return { note: "The project's script does not name a role file. Role rules that the script adds are inside the brief." };
    const { brief, processSource: source, rolePath } = captured;
    if (brief === undefined) return { note: "Shown together with the brief." };
    const path = source && rolePath ? join(source.clonePath, rolePath) : undefined;
    if (!source || !rolePath || !path || !brief.includes(path)) return { note: "The brief does not name a role file." };
    const unshown = (reason: string) => ({ note: `The session reads this file itself: ${path}. The preview cannot show it: ${reason}.` });
    try {
      const text = await readProcessBlob(source, rolePath, signal);
      if (text.includes("\u0000") || !await isExactText(source, rolePath, text, signal)) return unshown("the file is not text");
      return { source: `The session reads this file itself · ${path} at ${source.commit.slice(0, 7)}`, text };
    } catch (error) {
      signal.throwIfAborted();
      return unshown(message(error).includes("exceeds 1 MiB") ? "the file is larger than 1 MiB" : "the file cannot be read");
    }
  }

  function briefPart(rules: Rules, args: string[], captured: StartPreview, missingParent: boolean): Part {
    const { brief, source } = captured;
    if (brief === undefined || !source) {
      return { note: missingParent ? "Not built: there is no parent session."
        : captured.scriptError ? "Not built: the project's script refused." : "Not built: the launch is refused before the brief exists." };
    }
    const key = argument(args, "--card");
    const plan = z.object({ version: z.number(), state: z.string() }).safeParse(captured.plan).data;
    return { text: brief, source: [
      `${rules.method === "card" ? `Template ${rules.templateFile}` : `Script ${rules.script}`}, ${source.branch} at ${source.commit.slice(0, 7)}`,
      ...(key ? [`card ${key}${rules.method === "script" && !bundled(rules) ? " (from the arguments)" : ""}`] : []),
      ...(plan ? [`plan v${plan.version} (${plan.state})`] : []),
    ].join(" · ") };
  }

  return {
    /** Both lists are suggestions: a project without a linked tracker still previews, with typed values. */
    async options(id: string, signal: AbortSignal): Promise<PreviewOptions> {
      const builder = bundled(policy(id));
      const optional = () => { signal.throwIfAborted(); return []; };
      const tracker = await readLinkedTracker(bb.sdk, id, signal).catch(() => { signal.throwIfAborted(); return undefined; });
      const [cards, roles] = await Promise.all([
        tracker ? workBoard("listTasks", { projectId: tracker, omitBodies: true, excludeStatuses: ["done", "canceled"], limit: 500 }, openCards, signal)
          .then(value => value.tasks.map(({ key, title }) => ({ key, title }))).catch(optional) : [],
        // The bundled builder has its own roles: its discovery role is not a catalog key.
        builder ? builderRoles(id) : tracker ? workBoard("config.get", { projectId: tracker, key: "sessionRoles" }, roleCatalog, signal)
          .then(value => value.values.sessionRoles.map(role => role.key)).catch(optional) : [],
      ]);
      return { cards, roles, bundledBuilder: builder };
    },

    async preview({ projectId: id, args, parentThreadId }: { projectId: string; args: string[]; parentThreadId?: string }, signal: AbortSignal): Promise<PreviewResult> {
      const rules = policy(id);
      // Instruction mode builds no brief, so no parent would help: its refusal comes first.
      const parent: Parent | null = rules.method !== "script" && rules.method !== "card" ? null
        : parentThreadId ? { threadId: parentThreadId, label: parentThreadId }
        : await findParent(id, argument(args, "--card"), bundled(rules) && argument(args, "--role") === "lead", signal);
      const captured: StartPreview = {};
      let refusal: PreviewResult["refusal"] = null;
      if (!parent) refusal = { message: wrongModeMessage, reasonCode: "wrong_mode" };
      else if ("missing" in parent) refusal = { message: parent.missing };
      else {
        try {
          // The parent counts as the caller: it is the session that would run this launch.
          await start({ projectId: id, parentThreadId: parent.threadId, args }, signal, true, parent.threadId, captured);
        } catch (error) {
          signal.throwIfAborted();
          // A limit of the preview, not a refusal that a launch would get.
          if (error instanceof StartRefusal && error.reasonCode === "preview_brief_file") throw error;
          refusal = { message: captured.scriptError ?? message(error),
            ...(error instanceof StartRefusal ? { reasonCode: error.reasonCode } : {}) };
        }
      }
      // Read after the dry run, which may have updated the process clone.
      const { root, skills } = await projectRules(id, signal);
      const gate = spawnInstructions(id, null);
      const missingParent = parent !== null && "missing" in parent;
      return {
        parent: parent && "label" in parent ? parent.label : null,
        brief: briefPart(rules, args, captured, missingParent),
        roleFile: await roleFile(id, rules, captured, refusal, signal),
        root,
        skills,
        gate: gate === null ? { note: "Spawn Gate is off for this project, so it adds nothing." }
          : { source: "Spawn Gate · a session sees its own ID instead of <parent-thread-id>", text: gate },
        refusal,
      };
    },
  };
}
