import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { Link, Row } from "./store";

const projectSchema = z.object({
  id: z.string(),
  prefix: z.string(),
  name: z.string(),
  linkedBbProjectId: z.string().nullable(),
  statuses: z.array(z.object({ id: z.string(), name: z.string().optional() })).optional(),
  workflowPolicy: z
    .object({
      doneStatus: z.string().nullish(),
      canceledStatus: z.string().nullish(),
      planningStatus: z.string().nullish(),
      inProgressStatus: z.string().nullish(),
      reviewStatus: z.string().nullish(),
      testingStatus: z.string().nullish(),
      bugfixStatus: z.string().nullish(),
    })
    .optional(),
});
export type Project = z.infer<typeof projectSchema>;
export type TaskSource = { label: string; url: string };
const sourceSchema = z.object({ label: z.string(), url: z.string() });
const card = z.object({
  id: z.string(),
  key: z.string(),
  projectId: z.string(),
  status: z.string(),
  source: sourceSchema.optional(),
});
const detail = card.extend({ title: z.string() });
const mutationResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), task: card }),
  z.object({ ok: z.literal(false), error: z.object({ code: z.string(), message: z.string().optional() }) }),
]);

function isUnknownSourceField(error: unknown): boolean {
  if (typeof error === "object" && error !== null && Reflect.get(error, "code") === "invalid_input") return true;
  return error instanceof Error && /unrecognized key/i.test(error.message);
}
export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}
// Work Board's workflow roles. Only the progress role falls back on explicit null.
export function taskState({ workflowPolicy: policy = {}, statuses }: Project, status: string) {
  const { doneStatus = "done", canceledStatus = "canceled", inProgressStatus, planningStatus } = policy;
  if (statuses?.length && !statuses.some((s) => s.id === status)) return;
  if (status === doneStatus) return "done";
  if (status === canceledStatus) return "canceled";
  if (status === (inProgressStatus ?? "in_progress") || status === planningStatus) return "working";
}
/** Whether the status is one that follows work, so the task has been taken already. */
export function pastStart({ workflowPolicy: policy = {} }: Project, status: string) {
  const { reviewStatus = "in_review", testingStatus = "in_testing", bugfixStatus = "bugfix" } = policy;
  return [reviewStatus, testingStatus, bugfixStatus].includes(status);
}

// Match Work Board's shared/queue-place.ts and card-state.tsx display rules.
export function queuePlaces(entries: Awaited<ReturnType<Board["queue"]>>) {
  const places = new Map<string, number>();
  const lanes = new Map<string, number>();
  let ready = 0;
  for (const entry of entries) {
    const lane = entry.threadId ? (lanes.get(entry.threadId) ?? 0) + 1 : 0;
    if (entry.threadId) lanes.set(entry.threadId, lane);
    const reason = entry.waiting?.reason;
    const waiting = entry.waiting?.cap || (reason === "behind_head" && entry.threadId !== null) ||
      ["blocked", "auto_skipped", "start_unresolved", "delivery_held"].includes(reason ?? "");
    if (waiting) continue;
    ready++;
    if (entry.threadId === null || entry.waiting || lane !== 1) places.set(entry.taskId, ready);
  }
  return places;
}

export class Board {
  warnedUnsupportedSource = false;
  constructor(readonly bb: BbPluginApi) {}
  private async rpc<T extends z.ZodType>(
    method: string,
    input: Parameters<BbPluginApi["sdk"]["plugins"]["callRpc"]>[0]["input"],
    outputSchema: T,
  ) {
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
  async statusCounts(projectId: string) {
    return (await this.rpc("statusCardCounts", { projectId }, z.object({
      counts: z.record(z.string(), z.object({ cards: z.number().int(), archived: z.number().int() })),
    }))).counts;
  }
  async closed(projectId: string, from: string, to: string) {
    const schema = z.object({ cards: z.array(z.object({ key: z.string(), title: z.string(),
      closedAt: z.string().nullable(), outcome: z.enum(["done", "canceled"]).nullable(), gaps: z.array(z.string()) })),
      nextCursor: z.string().nullable() });
    const tasks: { key: string; title: string; outcome: string | null }[] = [];
    let count = 0, done = 0, canceled = 0, incomplete = false, cursor: string | null = null;
    do {
      const page: z.infer<typeof schema> = await this.rpc("deliveryHistory", { projectId, from, to, limit: 200, ...(cursor ? { cursor } : {}) }, schema);
      for (const card of page.cards) {
        if (card.gaps.includes("status_history_incomplete")) incomplete = true;
        if (card.closedAt && Date.parse(card.closedAt) >= Date.parse(from) && Date.parse(card.closedAt) < Date.parse(to)) {
          count++;
          if (card.outcome === "done") done++;
          if (card.outcome === "canceled") canceled++;
          if (tasks.length < 50) tasks.push({ key: card.key, title: card.title, outcome: card.outcome });
        }
      }
      cursor = page.nextCursor;
    } while (cursor);
    return { from, to, count, done, canceled, tasks, truncated: count > tasks.length, incomplete,
      note: "Current closures in [from, to), including archived cards; canceled cards are marked. Incomplete means some closure times are unknown." };
  }
  async taskByKey(key: string) {
    return (await this.rpc("getTaskByKey", { taskKey: key }, z.object({ task: detail.nullable() }))).task;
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
  // Reopened cards need checking too. Read rows without descriptions in Work Board's batches of 500.
  async rows(ids: string[]) {
    const tasks = new Map<string, z.infer<typeof card>>();
    for (let i = 0; i < ids.length; i += 500) {
      const taskIds = ids.slice(i, i + 500);
      const page = await this.rpc("listTaskRows", { taskIds }, z.object({ tasks: z.array(card) }));
      for (const task of page.tasks) tasks.set(task.id, task);
    }
    return tasks;
  }
  async queue(projectId: string) {
    return (await this.rpc("projectQueueList", { projectId }, z.object({
      entries: z.array(z.object({ taskId: z.string(), position: z.number().int().positive(),
        threadId: z.string().nullable(), waiting: z.object({ reason: z.string(), cap: z.boolean().optional() }).optional() })),
    }))).entries;
  }
  async attachments(taskId: string) {
    return (await this.rpc("listAttachments", { taskId }, z.object({ attachments: z.array(z.object({ fileName: z.string() })) }))).attachments;
  }
  async upload(taskId: string, fileName: string, mime: string, bytes: Uint8Array, valid: () => boolean) {
    const { token } = await this.bb.sdk.plugins.token({ pluginId: "work-board" });
    if (!valid()) return;
    const url = new URL("/api/v1/plugins/work-board/http/attachments/upload", this.bb.server.loopbackBaseUrl);
    url.search = new URLSearchParams({ taskId, fileName, mime }).toString();
    const response = await fetch(url, { method: "POST", redirect: "error", headers: { "x-bb-plugin-token": token },
      body: new Uint8Array(bytes), signal: AbortSignal.timeout(30000) });
    if (!response.ok) {
      if (response.status >= 400 && response.status < 500 && response.status !== 429) return `Work Board rejected file (${response.status})`;
      throw new Error("Work Board attachment upload failed: " + response.status);
    }
  }
  async create(
    link: Link,
    row: Row,
    title: string,
    context: string,
    permalink: string,
    requiresResult: boolean,
    source?: TaskSource,
  ) {
    const criteria: string[] = row.result ? [row.result] : row.selected ? JSON.parse(row.selected) : [];
    const baseInput = {
      projectId: link.project,
      idempotencyKey: ["slack", link.team, link.channel, row.root].join("/"),
      title,
      description:
        "Slack · " +
        row.user +
        (permalink ? " · " + permalink : "") +
        "\n\n" +
        context
          .split("\n")
          .map((line) => "> " + line)
          .join("\n") +
        (!requiresResult && criteria.length ? "\n\nГотово, когда:\n" + criteria.map((item) => "- " + item).join("\n") : ""),
      ...(requiresResult && criteria.length ? { dodItems: criteria } : {}),
    };
    const send = (withSource: boolean) =>
      this.rpc("createTask", withSource && source ? { ...baseInput, source } : baseInput, mutationResult);
    try {
      const result = await send(true);
      if (result.ok) return { task: result.task, sourced: Boolean(source) };
      if (!source || result.error.code !== "task_source_refused") return null;
      const fallback = await send(false);
      if (!fallback.ok) return null;
      this.bb.log.warn(
        `Work Board refused task source (${result.error.message ?? result.error.code}); created ${fallback.task.key} without source.`,
      );
      return { task: fallback.task, sourced: false };
    } catch (error) {
      if (!source || !isUnknownSourceField(error)) throw error;
      const fallback = await send(false);
      if (!fallback.ok) return null;
      this.bb.log.warn(
        `Work Board does not accept task source yet (${describeError(error)}); created ${fallback.task.key} without source.`,
      );
      return { task: fallback.task, sourced: false };
    }
  }
  async setSource(
    taskId: string,
    source: TaskSource,
  ): Promise<{ outcome: "updated" } | { outcome: "unsupported" | "refused"; reason: string }> {
    try {
      const result = await this.rpc("updateTask", { taskId, source }, mutationResult);
      if (result.ok) return { outcome: "updated" };
      return { outcome: "refused", reason: result.error.message ?? result.error.code };
    } catch (error) {
      if (isUnknownSourceField(error)) return { outcome: "unsupported", reason: describeError(error) };
      if (error instanceof Error && /^Task not found\b/.test(error.message))
        return { outcome: "refused", reason: error.message };
      throw error;
    }
  }
}
