import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { WorkBoardCard } from "./work-board";

const projectSchema = z.object({ id: z.string(), statuses: z.array(z.object({ id: z.string() })),
  workflowPolicy: z.object({ inProgressStatus: z.string().nullish(), reviewStatus: z.string().nullish(),
    testingStatus: z.string().nullish(), bugfixStatus: z.string().nullish() }) });
const taskList = z.object({ tasks: z.array(z.object({ id: z.string(), key: z.string(), title: z.string() })) });
const threadsSchema = z.object({ taskThreads: z.array(z.object({ threadId: z.string(), role: z.string().nullable(), historicalLead: z.boolean() })) });
const filesSchema = z.object({ entries: z.array(z.object({ filename: z.string() })), truncated: z.boolean() });
const linksSchema = z.object({ links: z.array(z.object({ link: z.object({ repository: z.string(), excluded: z.boolean() }),
  snapshot: z.object({ number: z.number(), state: z.string(), files: filesSchema.nullish() }).nullable() })) });
const length = (s: string) => Array.from(s).length;
const codePointOrder = (left: string, right: string) => {
  const a = Array.from(left, c => c.codePointAt(0)!); const b = Array.from(right, c => c.codePointAt(0)!);
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
};

export async function readNeighbors(bb: BbPluginApi, card: WorkBoardCard, signal: AbortSignal): Promise<string | null> {
  try {
    const project = projectSchema.parse(card.project);
    const inWork = new Set(Object.values(project.workflowPolicy));
    const statuses = project.statuses.map(item => item.id).filter(id => inWork.has(id));
    if (!statuses.length) return null;
    async function rpc<T>(method: string, input: Record<string, string | string[] | boolean>, schema: z.ZodType<T>): Promise<T> {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      const result = await bb.sdk.plugins.callRpc({ pluginId: "work-board", method, input, outputSchema: schema, signal: deadline });
      deadline.throwIfAborted();
      return schema.parse(result);
    }
    const { tasks } = await rpc("listTasks", { projectId: project.id, type: "task", statuses, omitBodies: true }, taskList);
    const others = tasks.filter(task => task.key !== card.task.key);
    const lines: string[] = [];
    let size = 0;
    for (const task of others) {
      const { taskThreads } = await rpc("listTaskThreads", { taskId: task.id, reconcile: false }, threadsSchema);
      const lead = taskThreads.find(row => row.role === "lead" && !row.historicalLead)?.threadId;
      const { links } = await rpc("listPrLinks", { taskId: task.id }, linksSchema);
      const prs = links.flatMap(({ link, snapshot }) => {
        if (link.excluded || !snapshot || !["open", "draft"].includes(snapshot.state)) return [];
        let changed = "";
        if (snapshot.files?.entries.length) {
          const names = [...new Set(snapshot.files.entries.map(({ filename }) => filename.split("/").slice(0, -1).slice(0, 2).join("/") || "."))].sort(codePointOrder);
          const more = names.length - 4;
          changed = ` [${names.slice(0, 4).join(", ")}${more > 0 ? ` +${more} more` : ""}${snapshot.files.truncated ? " (file list truncated)" : ""}]`;
        }
        return [`PR ${link.repository}#${snapshot.number}${changed}`];
      });
      let title = task.title.trim().split(/\s+/u).join(" ");
      if (length(title) > 60) title = `${Array.from(title).slice(0, 59).join("")}…`;
      const line = [`- ${task.key} ${title}`, lead ? `lead ${lead}` : "no lead", prs.join("; ") || "no open PR"].join(" · ");
      size += length(line) + 1;
      if (size > 2000) {
        const prefix = card.task.key.slice(0, card.task.key.lastIndexOf("-"));
        lines.push(`- ${others.length - lines.length} more: \`bb work-board list --project ${prefix} --status ${statuses.join(",")}\``);
        break;
      }
      lines.push(line);
    }
    return lines.join("\n") || null;
  } catch {
    signal.throwIfAborted();
    return null;
  }
}
