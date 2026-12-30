import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { Board, Project } from "./board";
import { late, marker, requestText } from "./costs";
import type { Job, Store } from "./store";

export const responseTime = 10 * 60_000;
const startLimit = 60_000;
const idleLimit = 30 * 60_000;
export const unconfirmedProblem = "The session start is not confirmed yet.";
const name = z.union([
  z.literal(""),
  z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "Use lowercase letters, digits and hyphens"),
]);
export const settingValues = { answerer: z.enum(["manager", "session"]), sessionRole: name, sessionTier: name, cardRole: name, cardTier: name, cardEffort: z.enum(["", "low", "medium", "high", "xhigh"]) };
export type Setting = keyof typeof settingValues;
const columns = { answerer: "mode", sessionRole: "role", sessionTier: "tier", cardRole: "cardRole", cardTier: "cardTier", cardEffort: "cardEffort" } as const;
export type Answerer = {
  project: string;
  cardRole: string;
  cardTier: string;
  cardEffort: string;
  mode: "manager" | "session";
  role: string;
  tier: string;
  thread: string | null;
  job: string | null;
  used: number;
  problem: string;
  attemptProject: string | null;
  attemptJob: string | null;
  attemptAt: number | null;
};

const roleList = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("success"),
    roles: z.array(z.object({ role: z.string() })),
  }),
  z.object({ outcome: z.literal("refused"), reasonCode: z.string(), message: z.string(), retryable: z.boolean() }),
]);
const startOutput = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("success"), threadId: z.string() }),
  z.object({ outcome: z.literal("refused"), message: z.string() }),
]);
const tierList = z.object({ modelTiers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional() });
export class Sessions {
  private starting = new Set<string>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private disposed = false;
  constructor(
    private readonly bb: BbPluginApi,
    private readonly store: Store,
    private readonly board: Board,
    private readonly wake: () => void,
  ) {
    bb.onDispose(() => {
      this.disposed = true;
      for (const timer of this.timers) clearTimeout(timer);
    });
  }
  get(project: string): Answerer {
    return (
      this.store.one<Answerer>("SELECT * FROM answerers WHERE project=?", project) ?? {
        project,
        cardRole: "", cardTier: "", cardEffort: "",
        mode: "manager",
        role: "",
        tier: "",
        thread: null,
        job: null,
        used: 0,
        problem: "",
        attemptProject: null,
        attemptJob: null,
        attemptAt: null,
      }
    );
  }
  private update(project: string, values: Partial<Answerer>) {
    const before = this.get(project);
    const keys = Object.keys(values);
    this.store.run("INSERT OR IGNORE INTO answerers(project) VALUES(?)", project);
    this.store.run(
      "UPDATE answerers SET " + keys.map((k) => k + "=?").join(",") + " WHERE project=?",
      ...Object.values(values),
      project,
    );
    // The open settings page shows the live session and the start problem.
    const shown = (["thread", "problem"] as const).some((k) => k in values && values[k] !== before[k]);
    if (shown && !this.disposed) this.bb.realtime.publish("slack-changed", {});
  }
  /** The session handled a message: the idle limit counts from here. */
  touch(project: string) {
    this.update(project, { used: Date.now() });
  }
  set(project: string, key: Setting, value: string) {
    const column = columns[key];
    const before = this.get(project);
    if (before[column] === value) return;
    // An unconfirmed launch and its reason outlive a settings change.
    this.update(project, { [column]: value, ...(before.attemptJob ? {} : { problem: "" }) });
    if (!key.startsWith("card")) void this.end(project, "reconfigured");
    this.wake();
  }
  revoke(job: Job, reroute: boolean, session?: number | null) {
    if (reroute) this.store.reroute(job, session);
    else this.store.fail(job.id);
    if (job.state === "queued" && job.entry && job.manager)
      void this.bb.sdk.threads.queuedMessages
        .delete({ threadId: job.manager, queuedMessageId: job.entry })
        .catch(() => {});
  }
  /**
   * The session leaves a message undecided. One it has read goes to the project manager, so no session gets
   * it again. Without a manager it fails, as does one it has not read.
   */
  async drop(job: Job, reason: string) {
    // A failed lookup keeps the message: dispatch fails it later if there is no manager.
    const manager = job.state === "read" && (await this.board.manager(job.project).then(Boolean, () => true));
    // It may have been decided or routed meanwhile.
    if (this.store.job(job.id)?.state !== job.state) return;
    if (manager) this.store.handover(job, { ...this.store.talk(job.source ?? job.id), reason });
    else this.store.fail(job.id);
    this.wake();
  }
  private undecided(project: string, thread: string) {
    return this.store.all<Job>(
      "SELECT * FROM jobs WHERE project=? AND session=1 AND manager=? AND state IN ('queued','sent','read')",
      project,
      thread,
    );
  }
  private archive(threadId: string) {
    return this.bb.sdk.threads
      .archive({ threadId })
      .catch(() => this.bb.log.warn("Could not archive a Slack session."));
  }
  /**
   * Forget the live session and archive it. After a settings change every unanswered message is routed
   * again. A session that is gone drops its read messages, and its first message, if unread, goes to the
   * manager.
   */
  async end(project: string, why: "reconfigured" | "gone", archive = true, reason = "The Slack session is gone.") {
    // Read messages leave first, while the session is still recorded: nothing can give them to a session meanwhile.
    const stored = this.get(project).thread;
    if (why === "gone" && stored)
      for (const job of this.undecided(project, stored))
        if (job.state === "read") await this.drop(job, reason);
    const { thread, job: first } = this.get(project);
    // Another session may have replaced the stored one during those lookups.
    if (!thread || thread !== stored) return;
    this.update(project, { thread: null, job: null, used: 0 });
    for (const job of this.undecided(project, thread)) {
      if (why === "reconfigured") this.revoke(job, true, null);
      else this.revoke(job, job.state !== "read", job.id === first ? 0 : null);
    }
    if (archive) void this.archive(thread);
    this.wake();
  }
  /** The stored session if it can still take messages, else null after forgetting it. */
  async live(project: string) {
    const { thread: threadId } = this.get(project);
    if (!threadId) return null;
    const linked = (await this.board.projects()).find((p) => p.id === project)?.linkedBbProjectId;
    const thread = await this.bb.sdk.threads.get({ threadId }).catch((error) => {
      if (error?.code === "thread_not_found" || error?.message === "thread_not_found") return null;
      throw error;
    });
    if (this.get(project).thread !== threadId) return null;
    const closed = !thread || !!thread.archivedAt || !!thread.deletedAt;
    if (!thread || closed || thread.status === "error" || thread.projectId !== linked) {
      await this.end(project, "gone", !closed);
      return null;
    }
    return thread;
  }
  private spawnGate<T extends z.ZodType>(method: string, input: Record<string, string>, outputSchema: T, ms: number) {
    return this.bb.sdk.plugins
      .callRpc({ pluginId: "spawn-gate", method, input, outputSchema, signal: AbortSignal.timeout(ms) })
      .then((data) => outputSchema.parse(data));
  }
  /** What settings may offer: the roles Spawn Gate lets Slack start and the project's tier names. */
  async options(linked: string | null) {
    const none = { roles: [] as string[], tiers: [] as string[] };
    if (!linked) return { ...none, rolesProblem: "The Work Board project has no linked bb project." };
    const [list, tiers] = await Promise.all([
      this.spawnGate("roles.list.v1", { projectId: linked }, roleList, 10_000).catch(() => null),
      this.spawnGate("config.get", { projectId: linked, key: "modelTiers" }, tierList, 10_000).catch(() => null),
    ]);
    return {
      roles: list?.outcome === "success" ? list.roles.map((r) => r.role) : [],
      tiers: Object.keys(tiers?.modelTiers ?? {}),
      rolesProblem: !list ? "Spawn Gate cannot list roles." : list.outcome === "refused" ? list.message : "",
    };
  }
  private async check(project: Project, config: Answerer) {
    const linked = project.linkedBbProjectId;
    if (!linked) return { reason: "The Work Board project has no linked bb project." };
    if (!config.role || !config.tier) return { reason: "Choose a role and a model for the session." };
    const list = await this.spawnGate("roles.list.v1", { projectId: linked }, roleList, 10_000).catch(() => null);
    if (!list) return { reason: "Spawn Gate cannot list roles." };
    if (list.outcome === "refused") return { reason: list.message };
    if (!list.roles.some((r) => r.role === config.role))
      return { reason: "Spawn Gate allows no role " + config.role + " for Slack." };
    const tiers = await this.spawnGate("config.get", { projectId: linked, key: "modelTiers" }, tierList, 10_000).catch(
      () => null,
    );
    if (!tiers?.modelTiers?.[config.tier]) return { reason: "Spawn Gate has no model tier " + config.tier + "." };
    return { linked };
  }
  /** Give the project's undecided messages to the manager and keep the reason. */
  private fallback(project: string, reason: string) {
    this.store.run("UPDATE jobs SET session=0 WHERE project=? AND state='waiting' AND session IS NULL", project);
    this.update(project, { problem: reason });
    this.bb.log.warn("Slack session not started: " + reason);
  }
  private closeAttempt(project: string, job: string, problem = "") {
    if (this.get(project).attemptJob === job)
      this.update(project, { attemptProject: null, attemptJob: null, attemptAt: null, problem });
  }
  /** A session that started for a message it will not take still spent on it. Cost it outside the message counts. */
  private spent(job: string, threadId: string) {
    this.store.run(
      `INSERT OR IGNORE INTO jobs(id,source,link,root,project,manager,state,session,started,deadline)
       SELECT ?,coalesce(source,id),link,root,project,?,'rerouted',1,1,0 FROM jobs WHERE id=?`,
      late + job,
      threadId,
      job,
    );
  }
  private unconfirmed(project: string, job: string) {
    if (this.get(project).attemptJob === job) this.update(project, { problem: unconfirmedProblem });
  }
  /**
   * Start one session for a waiting message. The call may outlive this pass: an attempt stays open until it
   * returns or its thread is found, and no replacement starts meanwhile.
   */
  async start(project: string, job: Job, brief: string) {
    const config = this.get(project);
    if (config.attemptJob) {
      if (!this.starting.has(project)) this.fallback(project, unconfirmedProblem);
      return;
    }
    const found = (await this.board.projects()).find((p) => p.id === project);
    if (!found) return;
    const checked = await this.check(found, config);
    const now = this.get(project);
    const changed = (["mode", "role", "tier"] as const).some((key) => now[key] !== config[key]);
    if (changed || this.store.job(job.id)?.state !== "waiting") return this.wake();
    if ("reason" in checked) return this.fallback(project, checked.reason!);
    const { linked } = checked;
    this.update(project, { attemptProject: linked, attemptJob: job.id, attemptAt: Date.now() });
    this.starting.add(project);
    const timer = setTimeout(() => {
      this.starting.delete(project);
      this.unconfirmed(project, job.id);
      this.wake();
    }, startLimit);
    this.timers.add(timer);
    void this.bb.sdk.plugins
      .callRpc({
        pluginId: "spawn-gate",
        method: "roles.start.v1",
        input: {
          projectId: linked,
          role: config.role,
          tier: config.tier,
          title: "Slack · " + found.prefix,
          brief,
          permissionMode: "accept-edits",
        },
        outputSchema: startOutput,
      })
      .then((data) => this.started(config, job.id, linked, startOutput.parse(data)))
      .catch(() => this.unconfirmed(project, job.id))
      .finally(() => {
        clearTimeout(timer);
        this.timers.delete(timer);
        this.starting.delete(project);
        this.wake();
      });
  }
  private async started(config: Answerer, id: string, linked: string, result: z.infer<typeof startOutput>) {
    const { project } = config;
    // A refusal is definitive: there is no thread to find later, so a failed read must not leave the attempt open.
    const projects = await this.board.projects().catch((error) => {
      if (result.outcome !== "refused") throw error;
      return null;
    });
    const now = this.get(project);
    const job = this.store.job(id);
    const same =
      now.mode === config.mode &&
      now.role === config.role &&
      now.tier === config.tier &&
      (!projects || projects.find((p) => p.id === project)?.linkedBbProjectId === linked);
    if (result.outcome === "refused") {
      this.closeAttempt(project, id, same ? result.message : "");
      if (same) this.fallback(project, result.message);
      return;
    }
    const wanted = same && job?.state === "waiting" && job.session === null && !!this.store.current(job.link);
    this.store.db.transaction(() => {
      this.closeAttempt(project, id);
      if (!wanted) return;
      this.update(project, { thread: result.threadId, job: id, used: Date.now() });
      this.store.run(
        "UPDATE jobs SET manager=?,session=1,state='sent',started=1,deadline=? WHERE id=?",
        result.threadId,
        Date.now() + responseTime,
        id,
      );
    })();
    if (wanted) return;
    this.spent(id, result.threadId);
    await this.archive(result.threadId);
  }
  // Only the message marker identifies the thread of a launch that never returned.
  private async findLost({ project, attemptProject, attemptJob, attemptAt }: Answerer) {
    const thread = await findStartedThread(this.bb, attemptProject!, attemptJob!, attemptAt!);
    if (!thread) return;
    if (!thread.archivedAt) await this.bb.sdk.threads.archive({ threadId: thread.id });
    this.spent(attemptJob!, thread.id);
    this.closeAttempt(project, attemptJob!);
    this.wake();
  }
  /** The minute pass: find lost launches and close idle sessions. */
  async reconcile() {
    for (const row of this.store.all<Answerer>("SELECT * FROM answerers")) {
      try {
        if (row.attemptJob && !this.starting.has(row.project)) await this.findLost(row);
        if (!this.get(row.project).thread) continue;
        const open = this.store.one(
          `SELECT 1 FROM jobs WHERE project=? AND ((session=1 AND state IN ('queued','sent','read','posting'))
           OR (session IS NULL AND state='waiting'))`,
          row.project,
        );
        if (open) this.update(row.project, { used: Date.now() });
        else if (Date.now() - this.get(row.project).used >= idleLimit) await this.end(row.project, "gone");
      } catch {
        this.bb.log.warn("Could not reconcile a Slack session. Will retry.");
      }
    }
  }
}

// The first request marker identifies a start whose RPC reply was lost.
export async function findStartedThread(bb: BbPluginApi, projectId: string, id: string, attempted: number) {
  for (const archived of [false, true]) {
    for (let offset = 0; ; offset += 200) {
      const page = await bb.sdk.threads.list({ projectId, originPluginId: "spawn-gate", archived, includeHidden: true, limit: 200, offset });
      for (const thread of page) {
        if (thread.createdAt < attempted) continue;
        const [first] = await bb.sdk.threads.events.list({ threadId: thread.id, types: ["client/turn/requested"], order: "asc", limit: "1" });
        if (first && requestText(first.data).includes(marker(id))) return thread;
      }
      if (page.length < 200) break;
    }
  }
  return null;
}
