import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { Link, Row } from "./store";

const projectSchema = z.object({
  id: z.string(),
  prefix: z.string(),
  name: z.string(),
  linkedBbProjectId: z.string().nullable(),
  statuses: z.array(z.object({ id: z.string() })).optional(),
  workflowPolicy: z.object({ doneStatus: z.string().nullable().optional() }).optional(),
});
export type Project = z.infer<typeof projectSchema>;
const card = z.object({ id: z.string(), key: z.string(), projectId: z.string(), status: z.string() });
const detail = card.extend({ title: z.string() });
export const doneStatus = (project: Project) => {
  // Work Board omits the default role, while explicit null disables it.
  const { doneStatus: done = "done" } = project.workflowPolicy ?? {};
  return done;
};

export class Board {
  constructor(readonly bb: BbPluginApi) {}
  private async rpc<T extends z.ZodType>(method: string, input: Record<string, string | string[]>, outputSchema: T) {
    const data = await this.bb.sdk.plugins.callRpc({
      pluginId: "work-board",
      method,
      input,
      outputSchema,
      signal: AbortSignal.timeout(10000),
    });
    return outputSchema.parse(data);
  }
  async projects() {
    return (await this.rpc("listProjects", {}, z.object({ projects: z.array(projectSchema) }))).projects;
  }
  async setting(projectId: string, key: "manager" | "dodEnabled") {
    const out = await this.rpc(
      "config.get",
      { projectId, key },
      z.object({ projectId: z.literal(projectId), values: z.record(z.string(), z.unknown()) }),
    );
    return out.values[key];
  }
  async requiresResult(projectId: string) {
    return z.enum(["on", "off"]).parse(await this.setting(projectId, "dodEnabled")) === "on";
  }
  async manager(projectId: string) {
    const project = (await this.projects()).find((p) => p.id === projectId);
    if (!project?.linkedBbProjectId) return null;
    const threadId = await this.setting(projectId, "manager");
    if (typeof threadId !== "string" || !threadId) return null;
    const thread = await this.bb.sdk.threads.get({ threadId }).catch((error) => {
      if (error?.code === "thread_not_found" || error?.message === "thread_not_found") return null;
      throw error;
    });
    if (!thread) return null;
    if (
      thread.id !== threadId ||
      thread.archivedAt ||
      thread.deletedAt ||
      thread.projectId !== project.linkedBbProjectId
    )
      return null;
    return thread;
  }
  async get(taskId: string) {
    return (await this.rpc("getTask", { taskId }, z.object({ task: detail.nullable() }))).task;
  }
  async create(link: Link, row: Row, context: string, permalink: string) {
    const result = await this.rpc(
      "createTask",
      {
        projectId: link.project,
        idempotencyKey: ["slack", link.team, link.channel, row.root].join("/"),
        title: row.text.replace(/\s+/g, " ").slice(0, 120),
        description:
          "Slack · " +
          row.user +
          " · " +
          permalink +
          "\n\n" +
          context
            .split("\n")
            .map((line) => "> " + line)
            .join("\n"),
        ...(row.result ? { dodItems: [row.result] } : {}),
      },
      z.discriminatedUnion("ok", [
        z.object({ ok: z.literal(true), task: card }),
        z.object({ ok: z.literal(false), error: z.object({ code: z.string() }) }),
      ]),
    );
    return result.ok ? result.task : null;
  }
}
