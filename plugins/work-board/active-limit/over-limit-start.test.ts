import { afterEach, describe, expect, it } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { BB_PROJECT, MANAGER } from "../attention/fixtures";
import { registerDelegation } from "../delegate";
import { fixture as baseFixture, fixtures } from "../schedule/fixture";
import { OVER_LIMIT_ACTOR } from "../shared/active-limit";
import { registerActiveCardGate } from "./gate-rpc";
import { getLimit, listAudit, OVER_LIMIT_START_OVERAGE_CAUSE, OVER_LIMIT_START_PATH } from "./store";

afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

const LEAD = "thr_lead";
const GATE = { kind: "plugin" as const, pluginId: "spawn-gate" };
const LIMIT_REFUSAL = /^project_active_card_limit:/;

/** A project at a limit of one with its single slot taken by another card's lead. `gate` leaves Spawn Gate as the way sessions launch. */
async function fixture({ gate = false } = {}) {
  const f = baseFixture();
  registerDelegation(f.bb, f.store);
  registerActiveCardGate(f.bb, f.store);
  f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map((id) => makeThreadResponse({ id, status: "idle" } as never)));
  const holder = f.card("Held", "todo");
  f.store.tasks.upsertTaskThread({ taskId: holder.id, threadId: LEAD, presetName: "Attached", title: LEAD, liveStatus: "idle", linkOrigin: "manual" });
  f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(holder.id);
  const setLimit = async (limit: number) => {
    f.world.installed = false;
    const { revision } = getLimit(f.db, f.tracker.id);
    expect((await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit, expectedRevision: revision })).status).toBe("saved");
    f.world.installed = gate;
  };
  if (gate) {
    f.world.capability = "present";
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: BB_PROJECT, status: "idle" } as never));
  }
  await setLimit(1);
  const confirmation = { allowOverLimit: true as const, projectId: f.tracker.id };
  const start = (launch: Record<string, unknown>, extra: Record<string, unknown> = {}, caller?: { kind: "plugin"; pluginId: string }, taskId = f.task.id) =>
    f.call("startNow", { taskId, launch, actor: "owner", ...extra }, caller);
  const exceptions = () => listAudit(f.db, f.tracker.id, 100).reverse().filter((entry) => entry.actor === OVER_LIMIT_ACTOR);
  const history = (taskId = f.task.id) => f.store.tasks.listComments(taskId).map((comment) => comment.body).filter((body) => body.startsWith("Active-card limit exception"));
  return { ...f, setLimit, confirmation, start, exceptions, history };
}
type F = Awaited<ReturnType<typeof fixture>>;

/** Spawn Gate as it answers a capped Start now: its dry run asks Work Board's inspect, its live start reserves the slot under the launch id. */
const spawnGate = (f: F) => {
  f.world.startV2 = async (input: { dryRun: boolean; parentThreadId: string; workBoardLaunchId?: string }) => {
    const refused = (message: string) => ({ outcome: "refused", reasonCode: "project_active_card_limit", retryable: true, message });
    if (input.dryRun) {
      const seen = await f.call("activeCards.inspect.v1", { taskId: f.task.id, bbProjectId: BB_PROJECT }, GATE);
      return seen.admission === "full" ? refused("Work Board active-card limit: full") : { outcome: "success", result: { dryRun: true } };
    }
    const answer = await f.call("activeCards.reserve.v1", { attemptId: `scheduled-${input.workBoardLaunchId}`, taskId: f.task.id, bbProjectId: BB_PROJECT, parentThreadId: input.parentThreadId, role: "executor", workBoardLaunchId: input.workBoardLaunchId }, GATE);
    return "reservationId" in answer ? { outcome: "success", result: { dryRun: false, threadId: "thr_launched" } } : refused(answer.message);
  };
};

const routes = [
  { name: "a card queued for a lead", gate: false, prepare: async (f: F) => { await f.call("queueAdd", { taskId: f.task.id, threadId: "thr_exec", actor: "owner" }); return { kind: "thread" }; } },
  { name: "an agent start", gate: false, prepare: async (f: F) => f.viaAgent },
  { name: "a Spawn Gate start", gate: true, prepare: async (f: F) => { spawnGate(f); return f.gate; } },
];
const startedOk = (result: { queueStart?: { state: string }; scheduledStart?: { state: string; error?: string } }) =>
  expect(result.queueStart?.state ?? result.scheduledStart).toEqual(result.queueStart ? "sent" : expect.objectContaining({ state: "launched" }));

describe.each(routes)("Start now above a full active-card limit: $name", ({ gate, prepare }) => {
  it("is refused without the confirmation and starts with it, recorded on the card and in the log", async () => {
    const f = await fixture({ gate });
    const launch = await prepare(f);
    await expect(f.start(launch)).rejects.toThrow(LIMIT_REFUSAL);
    expect(f.history()).toEqual([]);
    expect(f.exceptions()).toEqual([]);

    startedOk(await f.start(launch, { overLimitConfirmation: f.confirmation }));
    expect(f.history()).toEqual([expect.stringContaining(`Active-card limit exception on ${f.task.key}: started above the limit (project active-card limit: 1 of 1 slots in use before this start) by ${OVER_LIMIT_ACTOR}, Start now.`)]);
    expect(f.exceptions()).toEqual([
      expect.objectContaining({ outcome: "admitted", path: OVER_LIMIT_START_PATH, taskKey: f.task.key, occupancy: 2, limit: 1 }),
      expect.objectContaining({ outcome: "overage", occupancy: 2, cause: expect.stringMatching(new RegExp(`^${OVER_LIMIT_START_OVERAGE_CAUSE}:`)) }),
    ]);
  });

  it("starts as usual, with no exception, when a slot freed while the window was open", async () => {
    const f = await fixture({ gate });
    const launch = await prepare(f);
    await expect(f.start(launch)).rejects.toThrow(LIMIT_REFUSAL);
    await f.setLimit(2);
    startedOk(await f.start(launch, { overLimitConfirmation: f.confirmation }));
    expect(f.history()).toEqual([]);
    expect(f.exceptions()).toEqual([]);
  });
});

describe("who gets the exception", () => {
  it("refuses a command from the owner's terminal and from an agent at a full limit", async () => {
    const f = await fixture();
    await f.call("queueAdd", { taskId: f.task.id, threadId: "thr_exec", actor: "owner" });
    for (const env of [{ BB_THREAD_ID: "" }, { BB_THREAD_ID: MANAGER }]) {
      const result = await f.run(["start", f.task.key], env);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("project_active_card_limit");
    }
    expect(f.exceptions()).toEqual([]);
  });

  it("refuses another plugin with or without the confirmation, an agent's own name and another tracker's confirmation", async () => {
    const f = await fixture();
    const plugin = { kind: "plugin" as const, pluginId: "other-plugin" };
    await expect(f.start(f.viaAgent, {}, plugin)).rejects.toThrow(LIMIT_REFUSAL);
    await expect(f.start(f.viaAgent, { overLimitConfirmation: f.confirmation }, plugin)).rejects.toThrow("the owner app's own confirmation");
    await expect(f.start(f.viaAgent, { actor: MANAGER, overLimitConfirmation: f.confirmation })).rejects.toThrow("the owner app's own confirmation");
    await expect(f.start(f.viaAgent, { overLimitConfirmation: { allowOverLimit: true, projectId: f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "blue", linkedBbProjectId: BB_PROJECT }).id } })).rejects.toThrow("not in the tracker whose full limit was confirmed");
    expect(f.world.spawned).toEqual([]);
    expect(f.exceptions()).toEqual([]);
  });

  it("leaves the blocker refusal as it was", async () => {
    const f = await fixture();
    const blocker = f.card("Blocker", "todo");
    await f.call("addTaskDependency", { taskId: f.task.id, blockingTaskId: blocker.id });
    await expect(f.start(f.viaAgent, { overLimitConfirmation: f.confirmation })).rejects.toThrow("is blocked by");
    expect(f.exceptions()).toEqual([]);
  });
});
