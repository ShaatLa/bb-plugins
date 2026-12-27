import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { Job, Store } from "./store";

export const marker = (id: string) => "[slack-question " + id + "]";
// Id prefix of a row that only costs a late session. Its thread carries the message's own marker.
export const late = "late-";
type Event = { type: string; createdAt: number; data: unknown; scope: { kind: string; turnId?: string } };
const parts = z.array(z.object({ text: z.string().optional(), visibility: z.string().optional() }));
const requested = z.object({
  requestId: z.string(),
  source: z.string().optional(),
  input: parts.optional(),
  inputGroups: z.array(parts).optional(),
});
export const requestText = (data: unknown) => {
  const result = requested.safeParse(data);
  if (!result.success) return "";
  const groups = result.data.inputGroups?.length ? result.data.inputGroups : [result.data.input ?? []];
  return groups
    .flat()
    .map((i) => i.text ?? "")
    .join("\n");
};
const accepted = z.object({ clientRequestId: z.string() });

// A thread may have unrelated work before, after or alongside the question.
export function windowFor(events: Event[], id: string) {
  const request = events.flatMap((e) => {
    if (e.type !== "client/turn/requested") return [];
    const result = requested.safeParse(e.data);
    if (!result.success) return [];
    const { requestId, source, input, inputGroups } = result.data;
    const groups = inputGroups?.length ? inputGroups : [input ?? []];
    const messages = groups.flat();
    return messages.some((i) => i.text?.includes(marker(id)))
      ? [{ requestId, source, input: messages, grouped: groups.length > 1 }]
      : [];
  });
  const req = request[0];
  if (!req || request.length !== 1) return;
  const taken = events.find(
    (e) => e.type === "turn/input/accepted" && accepted.safeParse(e.data).data?.clientRequestId === req.requestId,
  );
  if (!taken || taken.scope.kind !== "turn" || !taken.scope.turnId) return;
  const turn = events.filter((e) => e.scope.turnId === taken.scope.turnId);
  const start = turn.find((e) => e.type === "turn/started")?.createdAt;
  const end = turn.find((e) => e.type === "turn/completed")?.createdAt;
  if (!start || !end || end <= start) return;
  // A spawn request carries the brief with the role text added, so its shape says nothing.
  const [first, ...hidden] = req.input;
  const own = req.source === "spawn" || (!!first?.text?.startsWith(marker(id)) && !first.text.includes("\n"));
  const mixed =
    req.grouped ||
    !own ||
    // The visible line may carry one agent-only part: the answering rules.
    hidden.length > 1 ||
    hidden.some((part) => part.visibility !== "agent-only") ||
    turn.filter((e) => e.type === "turn/input/accepted").length !== 1;
  return { start, end, mixed };
}

export async function capture(bb: BbPluginApi, store: Store, threadId: string) {
  const pending = store.all<Job>(
    "SELECT * FROM jobs WHERE manager=? AND leader IS NULL AND started=1 AND start IS NULL ORDER BY rowid DESC LIMIT 50",
    threadId,
  );
  if (!pending.length) return;
  const events = await bb.sdk.threads.events.list({
    threadId,
    order: "desc",
    limit: "100",
    types: ["client/turn/requested", "turn/input/accepted", "turn/started", "turn/completed"],
  });
  for (const job of pending) {
    const w = windowFor(events, job.id.replace(late, ""));
    if (w) store.run("UPDATE jobs SET start=?,end=?,mixed=? WHERE id=?", w.start, w.end, +w.mixed, job.id);
  }
}

const resultSchema = z.object({
  threadCount: z.number(),
  cost: z.object({
    usd: z.number().nonnegative().nullable(),
    estimated: z.boolean(),
    partial: z.boolean(),
    tokens: z.object({ freshIn: z.number(), cacheRead: z.number(), cacheWrite: z.number(), output: z.number() }),
  }),
});

type Timing = { session: number | null; posted: number; start: number; ts: string };
const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b),
    middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

export async function costs(bb: BbPluginApi, store: Store, project?: string) {
  const jobs = store.all<Job>("SELECT * FROM jobs WHERE leader IS NULL AND started=1 ORDER BY manager,start");
  const mixed = new Set<string>();
  let last: Job | undefined;
  for (const job of jobs) {
    if (job.mixed) mixed.add(job.id);
    if (job.start == null || job.end == null) continue;
    if (last && last.manager === job.manager && last.end! > job.start) {
      mixed.add(last.id);
      mixed.add(job.id);
      if (last.end! >= job.end) continue;
    }
    last = job;
  }
  const rows = jobs.filter((j) => !project || j.project === project);
  const items = store
    .all<Job>("SELECT * FROM jobs WHERE state!='rerouted'")
    .filter((j) => !project || j.project === project);
  const spend = new Map<string, { usd: number; tokens: number }>();
  let available = true;
  for (const job of rows) {
    if (mixed.has(job.id) || !available || !job.start || !job.end || !job.manager) continue;
    const input = { spans: [{ threadId: job.manager, from: job.start, to: job.end }], includeDescendants: false };
    try {
      const { cost, threadCount } = resultSchema.parse(
        await bb.sdk.plugins.callRpc({
          pluginId: "tokenomos",
          method: "costs.sum",
          input,
          outputSchema: resultSchema,
          signal: AbortSignal.timeout(3000),
        }),
      );
      const usage = Object.values(cost.tokens).reduce((sum, n) => sum + n, 0);
      if (threadCount !== 1 || cost.estimated || cost.partial || cost.usd === null || usage <= 0) continue;
      spend.set(job.id, { usd: cost.usd, tokens: usage });
    } catch {
      available = false;
    }
  }
  const summary = (own: (job: { session: number | null }) => boolean) => {
    const list = items.filter(own),
      turns = rows.filter(own);
    const count = (state: Job["state"]) => list.filter((item) => item.state === state).length;
    const answered = count("answered"),
      skipped = count("skipped"),
      offered = count("offered"),
      cancelled = count("cancelled");
    const failed = count("failed") + cancelled + count("unconfirmed");
    const measured = turns.filter((j) => spend.has(j.id));
    const combined = turns.filter((j) => mixed.has(j.id)).length;
    const total = (key: "usd" | "tokens") => measured.reduce((sum, j) => sum + spend.get(j.id)![key], 0);
    return {
      messages: list.length,
      turns: turns.length,
      answered,
      offered,
      skipped,
      cancelled,
      failed,
      pending: list.length - answered - offered - skipped - failed,
      measured: measured.length,
      mixed: combined,
      unknown: turns.length - measured.length - combined,
      coverage: turns.length ? measured.length / turns.length : null,
      usd: measured.length ? total("usd") : null,
      tokens: measured.length ? total("tokens") : null,
    };
  };
  // Followers of a batch share their leader's turn. A message claimed after that turn began did not wait.
  const timings = store.all<Timing & { project: string }>(
    `SELECT j.session,j.project,j.posted,coalesce(l.start,j.start) AS start,i.ts FROM jobs j
     LEFT JOIN jobs l ON l.id=j.leader JOIN inbox i ON i.id=coalesce(j.source,j.id)
     WHERE j.posted IS NOT NULL AND coalesce(l.start,j.start) IS NOT NULL`,
  );
  const group = (own: (job: { session: number | null }) => boolean) => {
    const times = timings
      .filter((t) => own(t) && (!project || t.project === project))
      .map((t) => ({ sent: Number(t.ts) * 1000, start: t.start, posted: t.posted }));
    return {
      ...summary(own),
      queueWaitMs: median(times.map((t) => Math.max(0, t.start - t.sent))),
      processingMs: median(times.map((t) => t.posted - Math.max(t.start, t.sent))),
      totalMs: median(times.map((t) => t.posted - t.sent)),
    };
  };
  // One entry per message, whatever happened to its job. A batch's spend counts once, by its leader.
  const alerts = () => {
    const list = store
      .all<{ id: string; state: string; project: string }>(
        "SELECT i.id,i.state,l.project FROM inbox i JOIN links l ON l.id=i.link WHERE i.alert=1",
      )
      .filter((a) => !project || a.project === project);
    const ids = new Set(list.map((a) => a.id));
    const jobs = new Map(items.map((j) => [j.source ?? j.id, j.state]));
    const counts = {
      received: list.length,
      waiting: 0,
      deleted: 0,
      answered: 0,
      offered: 0,
      skipped: 0,
      failed: 0,
      unconfirmed: 0,
      pending: 0,
    };
    for (const { id, state } of list) {
      const job = jobs.get(id);
      if (state === "alert") counts.waiting++;
      else if (state === "deleted") counts.deleted++;
      // Without a job it was closed when the channel stopped being Alerts.
      else if (!job || job === "failed" || job === "cancelled") counts.failed++;
      else if (job === "answered" || job === "offered" || job === "skipped" || job === "unconfirmed") counts[job]++;
      else counts.pending++;
    }
    const measured = rows.filter((j) => ids.has(j.source ?? j.id) && spend.has(j.id));
    const total = (key: "usd" | "tokens") =>
      measured.length ? measured.reduce((sum, j) => sum + spend.get(j.id)![key], 0) : null;
    return { ...counts, usd: total("usd"), tokens: total("tokens") };
  };
  return {
    ...summary(() => true),
    alerts: alerts(),
    questions: items.length,
    tokenomosUnavailable: !available,
    manager: group((j) => j.session !== 1),
    session: group((j) => j.session === 1),
  };
}
