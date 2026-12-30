import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { Board } from "./board";
import { marker } from "./costs";
import { findStartedThread, type Sessions } from "./session";
import type { Store } from "./store";

type Fill = { task: string; project: string; key: string; linked: string | null; thread: string | null; attempted: number | null; attached: number; idleSince: number | null };
const output = z.discriminatedUnion("outcome", [z.object({ outcome: z.literal("success"), threadId: z.string() }), z.object({ outcome: z.literal("refused"), message: z.string() })]);
const taskSchema = z.object({ archivedAt: z.string().nullish(), priority: z.string(), progressUpdatedBy: z.string().nullish(), progressUpdatedAt: z.string().nullish() });
const questionSchema = z.object({ askedByThread: z.string().nullish(), answeredBy: z.string().nullish(), updatedAt: z.string(), withdrawnAt: z.string().optional(), supersededBy: z.string().optional() });

export class Fills {
  private running = false;
  constructor(private bb: BbPluginApi, private store: Store, private board: Board, private sessions: Sessions, private wake: () => void) {}
  private async rpc<T extends z.ZodType>(pluginId: string, method: string, input: Parameters<BbPluginApi["sdk"]["plugins"]["callRpc"]>[0]["input"], outputSchema: T) {
    return outputSchema.parse(await this.bb.sdk.plugins.callRpc({ pluginId, method, input, outputSchema, signal: AbortSignal.timeout(60_000) }));
  }
  private finish(row: Fill, text: string) {
    this.store.db.transaction(() => {
      this.store.run("INSERT OR IGNORE INTO task_notices(task,project,key,text) VALUES(?,?,?,?)", row.task, row.project, row.key, text);
      this.store.run("DELETE FROM fills WHERE task=?", row.task);
    })();
    this.wake();
  }
  private fail(row: Fill, reason: string) {
    this.finish(row, `Slack: создана задача ${row.key}. Сессия не заполнила карточку: ${reason.replace(/\.+$/, "")}.`);
  }
  async pass() {
    if (this.running) return;
    this.running = true;
    try {
      for (const row of this.store.all<Fill>("SELECT * FROM fills ORDER BY rowid")) {
        try { await this.process(row); }
        catch (error) { this.bb.log.warn(`Could not reconcile a card fill: ${String(error)}`); }
      }
    } finally { this.running = false; }
  }
  private async process(row: Fill) {
    if (!row.attempted) {
      const config = this.sessions.get(row.project);
      if (!config.cardRole) return this.finish(row, `Slack: создана задача ${row.key}.`);
      const linked = (await this.board.projects()).find(p => p.id === row.project)?.linkedBbProjectId;
      if (!linked) return this.fail(row, "у проекта нет связанного проекта bb");
      if (!config.cardTier) return this.fail(row, "не выбран уровень модели");
      this.store.run("UPDATE fills SET linked=?,attempted=? WHERE task=? AND attempted IS NULL", linked, Date.now(), row.task);
      const brief = `${marker(row.task)}\nFill card ${row.key} from the discussion and files on the card, following your role. Write the description with acceptance criteria as a «Готово, когда» list and set the priority. Do not edit the structured Definition of done. Never take the lead role or add the card to the queue. Write the result as Current state with bb work-board update ${row.key} --progress "…". Ask owner questions on the card with bb work-board question add, then end the turn. After an owner answer, write Current state again with bb work-board update ${row.key} --progress "…". Do not message the manager.`;
      try {
        const result = await this.rpc("spawn-gate", "roles.start.v1", { projectId: linked, role: config.cardRole, tier: config.cardTier, ...(config.cardEffort ? { reasoningLevel: config.cardEffort } : {}), title: `Slack · ${row.key}`, brief }, output);
        if (result.outcome === "refused") return this.fail(row, result.message);
        this.store.run("UPDATE fills SET thread=? WHERE task=?", result.threadId, row.task);
      } catch { /* The start may have succeeded; recover by marker on a later pass. */ }
      return;
    }
    if (!row.thread) {
      const found = await findStartedThread(this.bb, row.linked!, row.task, row.attempted);
      if (found) this.store.run("UPDATE fills SET thread=? WHERE task=?", found.id, row.task);
      else if (Date.now() - row.attempted >= 5 * 60_000) this.fail(row, "запуск не подтверждён");
      return;
    }
    const [thread, { task }] = await Promise.all([
      this.bb.sdk.threads.get({ threadId: row.thread }).catch((e) => { if (e?.code === "thread_not_found" || e?.message === "thread_not_found") return null; throw e; }),
      this.rpc("work-board", "getTask", { taskId: row.task }, z.object({ task: taskSchema.nullable() })),
    ]);
    const live = thread && !thread.archivedAt && !thread.deletedAt;
    if (!task || task.archivedAt) {
      if (live) await this.bb.sdk.threads.archive({ threadId: row.thread });
      this.store.run("DELETE FROM fills WHERE task=?", row.task);
      return;
    }
    if (live && !row.attached) {
      try {
        await this.rpc("work-board", "taskThreadsAttach", { taskId: row.task, threadId: row.thread }, z.object({ threadId: z.string() }));
        this.store.run("UPDATE fills SET attached=1 WHERE task=?", row.task);
      } catch { this.bb.log.warn("Could not attach a card fill; will retry."); }
    }
    const { questions } = await this.rpc("work-board", "listQuestions", { taskId: row.task }, z.object({ questions: z.array(questionSchema) }));
    const own = questions.filter(q => q.askedByThread === row.thread && !q.withdrawnAt && !q.supersededBy);
    if (live && own.some(q => !q.answeredBy)) {
      this.store.run("UPDATE fills SET idleSince=NULL WHERE task=?", row.task);
      return;
    }
    const lastAnswer = own.filter(q => q.answeredBy).reduce((last, q) => Math.max(last, Date.parse(q.updatedAt)), 0);
    const filled = task.progressUpdatedBy === row.thread && !!task.progressUpdatedAt && Date.parse(task.progressUpdatedAt) >= lastAnswer;
    const idle = live && (thread.status === "idle" || thread.status === "error");
    const queue = idle ? await this.bb.sdk.threads.queuedMessages.list({ threadId: row.thread }) : [];
    if (filled && (!live || (idle && thread.status === "idle" && !queue.length))) {
      if (live) await this.bb.sdk.threads.archive({ threadId: row.thread });
      return this.finish(row, `Slack: задача ${row.key} заполнена, приоритет ${task.priority}. Выбери ей место в очереди.`);
    }
    if (!live) return this.fail(row, "сессия завершилась без отчёта");
    if (idle && !queue.length) {
      if (!row.idleSince) this.store.run("UPDATE fills SET idleSince=? WHERE task=?", Date.now(), row.task);
      else if (Date.now() - row.idleSince >= 10 * 60_000) {
        await this.bb.sdk.threads.archive({ threadId: row.thread });
        this.fail(row, "сессия завершилась без отчёта");
      }
    } else if (row.idleSince) this.store.run("UPDATE fills SET idleSince=NULL WHERE task=?", row.task);
  }
}
