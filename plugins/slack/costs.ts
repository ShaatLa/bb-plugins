import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { Job, Store } from "./store";

export const marker = (id: string) => "[slack-question " + id + "]";
type Event = { type: string; createdAt: number; data: unknown; scope: { kind: string; turnId?: string } };
const parts = z.array(z.object({ text: z.string().optional() }));
const requested = z.object({ requestId: z.string(), input: parts.optional(), inputGroups: z.array(parts).optional() });
const accepted = z.object({ clientRequestId: z.string() });

// A thread may have unrelated work before, after or alongside the question.
export function windowFor(events: Event[], id: string) {
  const request = events.flatMap((e) => {
    if (e.type !== "client/turn/requested") return [];
    const result = requested.safeParse(e.data);
    if (!result.success) return [];
    const { requestId, input, inputGroups } = result.data;
    const groups = inputGroups?.length ? inputGroups : [input ?? []];
    const messages = groups.flat();
    return messages.some((i) => i.text?.includes(marker(id)))
      ? [{ requestId, input: messages, grouped: groups.length > 1 }]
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
  const mixed =
    req.grouped ||
    req.input.length !== 1 ||
    !req.input[0].text?.startsWith(marker(id)) ||
    req.input[0].text.includes("\n") ||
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
    const w = windowFor(events, job.id);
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
  const count = (state: Job["state"]) => items.filter((item) => item.state === state).length;
  const answered = count("answered"),
    skipped = count("skipped"),
    offered = count("offered"),
    cancelled = count("cancelled");
  const failed = count("failed") + cancelled;
  let measured = 0,
    usd = 0,
    tokens = 0,
    combined = 0;
  let available = true;
  for (const job of rows) {
    if (mixed.has(job.id)) {
      combined++;
      continue;
    }
    if (!available || !job.start || !job.end || !job.manager) continue;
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
      measured++;
      usd += cost.usd;
      tokens += usage;
    } catch {
      available = false;
    }
  }
  return {
    questions: items.length,
    messages: items.length,
    turns: rows.length,
    answered,
    offered,
    skipped,
    cancelled,
    failed,
    pending: items.length - answered - offered - skipped - failed,
    measured,
    mixed: combined,
    unknown: rows.length - measured - combined,
    coverage: rows.length ? measured / rows.length : null,
    usd: measured ? usd : null,
    tokens: measured ? tokens : null,
    tokenomosUnavailable: !available,
  };
}
