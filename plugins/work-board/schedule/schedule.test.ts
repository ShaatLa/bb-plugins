import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MANAGER } from "../attention/fixtures";
import { historyLimits, receiptPolling } from "../steer";
import { fixture, fixtures, rpcError } from "./fixture";
import { recoverScheduledStarts } from "./service";
import { SCHEDULES_REMOVED, cancelPendingSchedules, claimManualStart, markerOf, recordOutcome } from "./store";
import { joinArgs, splitArgs } from "./when";

const limits = { ...historyLimits };
beforeEach(() => { receiptPolling.tries = 1; receiptPolling.delayMs = 0; });
afterEach(async () => { Object.assign(historyLimits, limits); vi.useRealTimers(); vi.restoreAllMocks(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

const live = (f: ReturnType<typeof fixture>) => f.world.starts.filter((call) => !call.dryRun);
/** Spawn Gate accepts the dry run and then answers the real start with `error`. */
const failsWith = (error: Error) => async (input: { dryRun: boolean }) => { if (input.dryRun) return { dryRun: true }; throw error; };

describe("the removed schedule", () => {
  it.each(["scheduleStart", "changeScheduledStart", "cancelScheduledStart", "listScheduledStartLog"])("%s refuses every input with a pointer to bb automations and stores nothing", async (method) => {
    const f = fixture();
    for (const input of [{}, { taskId: f.task.id, at: "+1h", launch: f.gate, actor: "owner" }])
      await expect(f.call(method, input)).rejects.toThrow(SCHEDULES_REMOVED);
    expect(f.start()).toBeUndefined();
    expect(f.world.starts).toEqual([]);
  });

  it("cancels a pending start once at upgrade, with a card note, and never launches it", async () => {
    const f = fixture();
    const other = f.card("Other", "todo");
    f.pendingSchedule(f.task.id);
    f.pendingSchedule(other.id);
    expect(cancelPendingSchedules(f.db)).toBe(2);
    expect(f.start()).toMatchObject({ state: "canceled" });
    expect(await f.info()).toBeNull();
    expect(f.comments("Scheduled start of % cancelled: Work Board no longer starts cards on a schedule; use bb automations. Nothing was launched.")).toHaveLength(1);
    expect(cancelPendingSchedules(f.db)).toBe(0);
    await f.sweep();
    expect(f.comments("%cancelled%")).toHaveLength(1);
    expect(f.to("thr_setter")).toEqual([]);
    expect(f.world.starts).toEqual([]);
    // The cancelled row holds nothing: the card starts by hand.
    expect((await f.startNow()).scheduledStart.state).toBe("launched");
  });
});

describe("Start now", () => {
  it("dry-runs the builder with the stored args and the caller as parent, then launches and attaches the session", async () => {
    const f = fixture();
    const { scheduledStart } = await f.startNow();
    const args = ["--card", f.task.key, "--role", "impl"];
    expect(f.world.starts).toEqual([true, false].map((dryRun) => ({ projectId: "proj_example", parentThreadId: "thr_setter", args, dryRun })));
    expect(scheduledStart).toMatchObject({ state: "launched", mode: "spawn_gate", setter: "thr_setter", manual: true, builderArgs: args, threadId: "thr_launched" });
    expect(f.comments()[0]).toContain("Started now by thr_setter: Spawn Gate `--card");
    expect(f.comments("Start launched thr_launched")).toHaveLength(1);
    expect(f.start()!.attached).toBe(true);
    expect(f.store.tasks.listTaskThreads(f.task.id).some((link) => link.threadId === "thr_launched")).toBe(true);
    await f.sweep(); await f.sweep();
    expect(live(f)).toHaveLength(1);
  });

  it("passes Card-mode arguments to Spawn Gate's dry run and launch", async () => {
    const f = fixture();
    f.world.method = "card";
    const args = ["--card", f.task.key, "--role", "lead", "--tier", "standard", "--effort", "medium", "--task", "Check card launch"];
    const expected = { projectId: "proj_example", parentThreadId: "thr_setter", args };
    const manual = await f.run(["start", f.task.key, "--", ...args]);
    expect(manual.exitCode).toBe(0);
    expect(manual.stdout).toContain(`Started ${f.task.key}: launched thr_launched`);
    expect(f.world.starts).toEqual([{ ...expected, dryRun: true }, { ...expected, dryRun: false }]);
  });

  it("returns a builder refusal with its reason code and stores nothing", async () => {
    const f = fixture();
    f.world.start = async () => { throw rpcError("handler_error", 'builder.py exited 1: {"reasonCode":"missing_required_sections"}\nno scope'); };
    await expect(f.startNow()).rejects.toThrow(/refuses these arguments \(missing_required_sections\)/);
    expect(f.start()).toBeUndefined();
    expect(f.comments("%")).toEqual([]);
  });

  it("refuses an agent in a Script-mode project and the gate launch in a project without it", async () => {
    const f = fixture();
    await expect(f.startNow(f.viaAgent)).rejects.toThrow(/Spawn Gate launches this project's sessions/);
    f.world.installed = false;
    await expect(f.startNow()).rejects.toThrow(/does not launch through Spawn Gate's Script or Card mode/);
    f.world.installed = true; f.world.method = "instruction";
    await expect(f.startNow()).rejects.toThrow(/does not launch through Spawn Gate/);
    expect((await f.startNow(f.viaAgent)).scheduledStart).toMatchObject({ mode: "preset", state: "launched" });
  });

  it("fails closed when the policy cannot be read or names an unknown method", async () => {
    const f = fixture();
    f.world.configFail = true;
    await expect(f.startNow(f.viaAgent)).rejects.toThrow(/could not read the Spawn Gate launch policy/);
    await expect(f.startNow()).rejects.toThrow(/could not read the Spawn Gate launch policy/);
    f.world.configFail = false; f.world.listFail = true;
    await expect(f.startNow(f.viaAgent)).rejects.toThrow(/could not read the Spawn Gate launch policy/);
    f.world.listFail = false; f.world.method = "future-method";
    const manual = await f.run(["start", f.task.key]);
    expect(manual.stderr).toMatch(/could not read the Spawn Gate launch policy/i);
    expect(manual.exitCode).not.toBe(0);
    expect(f.start()).toBeUndefined();
    expect(f.world.starts).toHaveLength(0);
    expect(f.world.spawned).toHaveLength(0);
  });

  it("refuses a closed card and a project without a manager for the owner", async () => {
    const f = fixture();
    const done = f.card("Done card", "done");
    await expect(f.startNow(f.gate, "thr_setter", done.id)).rejects.toThrow(/closed or archived/);
    f.db.prepare("DELETE FROM attention_manager").run();
    await expect(f.startNow(f.gate, "owner")).rejects.toThrow(/no manager thread to own the launched session/);
    expect(f.start()).toBeUndefined();
  });

  it("fills the project's scheduledStartArgs setting, and the card key", async () => {
    const f = fixture();
    await f.call("config.set", { projectId: f.tracker.id, key: "scheduledStartArgs", value: "--card {key} --role check --reason 'night run'" });
    expect((await f.call("config.get", { projectId: f.tracker.id, key: "scheduledStartArgs" })).values.scheduledStartArgs).toContain("--role check");
    await f.startNow({ kind: "gate" });
    expect(f.world.starts.at(-1)!.args).toEqual(["--card", f.task.key, "--role", "check", "--reason", "night run"]);
    expect(splitArgs(`a "b c" d\\ e 'f g'`)).toEqual(["a", "b c", "d e", "f g"]);
  });

  it("joins arguments so that splitting gives the same array back", () => {
    for (const args of [["--reason", "night run"], [""], ['a"b'], ["c\\d"], ["it's"], ["--card", "{key}", "--role", "impl"], ["a  b", "", "'", "\\", "x\ty", "$HOME", "é ü"], []]) expect(splitArgs(joinArgs(args))).toEqual(args);
    expect(joinArgs(["--reason", "night run"])).toBe("--reason 'night run'");
  });

  it("refuses, spawning nothing, when the project's launch policy changes while the start is prepared", async () => {
    const f = fixture();
    f.world.start = async (input) => { if (input.dryRun) f.world.method = "instruction"; return input.dryRun ? { dryRun: true } : { dryRun: false, threadId: "thr_launched" }; };
    expect((await f.startNow()).scheduledStart).toMatchObject({ state: "refused", error: expect.stringContaining("launch policy changed") });
    expect(live(f)).toHaveLength(0);
  });

  it("records a refusal with its reason code, writes one comment, and sends one notice to the caller", async () => {
    const f = fixture();
    f.world.start = failsWith(rpcError("invalid_input", 'Spawn Gate refused this launch. {"reasonCode":"scope_mismatch"}'));
    expect((await f.startNow()).scheduledStart).toMatchObject({ state: "refused", reasonCode: "scope_mismatch" });
    expect(f.comments("%refused%")).toHaveLength(1);
    await f.sweep();
    expect(f.to("thr_setter")).toEqual([expect.stringMatching(/was refused and nothing was started/)]);
    await f.sweep(); await f.sweep();
    expect(f.to("thr_setter")).toHaveLength(1);
    expect(live(f)).toHaveLength(1);
  });

  it("tells the parent of a caller archived since, and the manager for the owner", async () => {
    const f = fixture();
    // The caller is archived between the dry run and the launch: the session goes under its live parent, which is saved.
    f.world.start = async (input) => {
      if (!input.dryRun) throw rpcError("invalid_input", "bad args");
      f.threads.threads.set("thr_setter", { archived: true, parent: "thr_parent" });
      return { dryRun: true };
    };
    expect((await f.startNow()).scheduledStart.parentThreadId).toBe("thr_parent");
    expect(live(f).map((call) => call.parentThreadId)).toEqual(["thr_parent"]);
    await f.sweep();
    expect(f.to("thr_parent")).toHaveLength(1);
    expect(f.to("thr_parent")[0]).toContain("You get this because thr_setter is archived or gone.");
    const g = fixture();
    g.world.start = failsWith(rpcError("invalid_input", "bad args"));
    await g.startNow(g.gate, "owner");
    await g.sweep();
    expect(g.to(MANAGER)).toHaveLength(1);
    expect(g.to(MANAGER)[0]).toContain("the start was made by the owner");
  });

  it("stores a lost response as unknown, never failed, with a notice and a comment, and never relaunches", async () => {
    const f = fixture();
    f.world.start = failsWith(rpcError("transport_error", "request timed out"));
    expect((await f.startNow()).scheduledStart).toMatchObject({ state: "unknown", error: expect.stringContaining("timed out") });
    expect(f.comments("%outcome unknown%")).toHaveLength(1);
    await f.sweep(); await f.sweep();
    expect(f.to("thr_setter")).toEqual([expect.stringMatching(/has an unknown outcome/)]);
    expect(f.to("thr_setter")[0]).toContain(`bb work-board start ${f.task.key} --launched <thread> | --not-launched`);
    expect(live(f)).toHaveLength(1);
    // An unknown handler error (for example a failed spawn call) is unknown too.
    const g = fixture();
    g.world.start = failsWith(rpcError("handler_error", "HTTP 502: bad gateway"));
    expect((await g.startNow()).scheduledStart.state).toBe("unknown");
  });

  it("does not double the period when the error already ends with one", async () => {
    const f = fixture();
    f.world.start = failsWith(rpcError("handler_error", "HTTP 409: This project checkout has no usable git branch."));
    expect((await f.startNow()).scheduledStart.state).toBe("unknown");
    await f.sweep();
    const [text] = f.to("thr_setter");
    expect(text).toContain("unknown outcome: HTTP 409: This project checkout has no usable git branch. A session may exist");
    expect(text).not.toContain("..");
    expect(f.comments("%outcome unknown%")[0]).not.toContain("..");
    // A refusal reads the same way.
    const g = fixture();
    g.world.start = failsWith(rpcError("invalid_input", "Bad arguments."));
    await g.startNow();
    await g.sweep();
    expect(g.to("thr_setter")[0]).toContain("nothing was started: Bad arguments. ");
    expect(g.to("thr_setter")[0]).not.toContain("..");
  });

  it("attaches a launched Spawn Gate session on a later sweep when the first attach failed", async () => {
    const f = fixture();
    const real = f.threads.sdk.threads.get;
    let fail = true;
    f.harness.sdk.stub("threads.get", async (args: { threadId: string }) => { if (fail && args.threadId === "thr_launched") throw new Error("not ready"); return real(args); });
    await f.startNow();
    expect(f.start()).toMatchObject({ state: "launched", attached: false });
    fail = false;
    await f.sweep();
    expect(f.start()!.attached).toBe(true);
    expect(f.store.tasks.listTaskThreads(f.task.id).some((link) => link.threadId === "thr_launched")).toBe(true);
  });
});

describe("restart and crash safety", () => {
  it("turns a launching row into unknown at startup and never relaunches it", async () => {
    const f = fixture();
    claimManualStart(f.db, { taskId: f.task.id, launch: { mode: "spawn_gate", args: [] }, setter: "thr_setter", parentThreadId: "thr_setter" });
    expect((await f.info())!.state).toBe("launching");
    expect(recoverScheduledStarts(f.db)).toBe(1);
    expect((await f.info())!.state).toBe("unknown");
    await f.sweep();
    expect(f.world.starts).toHaveLength(0);
    expect((await f.info())!.state).toBe("unknown");
    expect(f.to("thr_setter")).toEqual([expect.stringMatching(/has an unknown outcome/)]);
  });

  it("reconciles an agent start by its marker: exactly one child, and two unknown starts each find only their own", async () => {
    const f = fixture();
    f.world.installed = false;
    const other = f.card("Other card", "todo");
    const agent = { mode: "preset" as const, agent: { providerId: "codex", model: "gpt-5" } };
    const mine = f.unknownStart({ launch: agent }), theirs = f.unknownStart({ taskId: other.id, launch: agent });
    expect([mine.state, theirs.state]).toEqual(["unknown", "unknown"]);
    const created = Date.now();
    f.world.children.push({ id: "thr_mine", parentThreadId: "thr_setter", createdAt: created }, { id: "thr_theirs", parentThreadId: "thr_setter", createdAt: created }, { id: "thr_unrelated", parentThreadId: "thr_setter", createdAt: created });
    f.threads.dispatch(`Seed ${markerOf(mine.launchId!)}`, "thr_mine");
    f.threads.dispatch(`Seed ${markerOf(theirs.launchId!)}`, "thr_theirs");
    f.threads.dispatch("An unrelated first prompt", "thr_unrelated");
    await f.sweep();
    expect(await f.info(f.task.id)).toMatchObject({ state: "launched", threadId: "thr_mine" });
    expect(await f.info(other.id)).toMatchObject({ state: "launched", threadId: "thr_theirs" });
    expect(f.comments("%found by its marker%")).toHaveLength(1);
    expect(f.store.tasks.listTaskThreads(f.task.id).some((link) => link.threadId === "thr_mine")).toBe(true);
  });

  it("saves the parent a launch uses, so a lost response after a spawn under a new parent reconciles to that session", async () => {
    const f = fixture();
    f.world.installed = false;
    f.world.spawnLoseResponse = true;
    // The caller is archived after the claim's parent was read: the session goes under its live parent.
    f.world.catalog.onCall = () => { f.threads.threads.set("thr_setter", { archived: true, parent: "thr_parent" }); };
    expect((await f.startNow(f.viaAgent)).scheduledStart).toMatchObject({ state: "unknown", parentThreadId: "thr_parent" });
    expect(f.world.spawned).toHaveLength(1);
    expect(f.world.spawned[0]!.parentThreadId).toBe("thr_parent");
    // The spawned session exists under that parent, carrying the marker in its first prompt.
    f.world.children.push({ id: "thr_spawned_1", parentThreadId: "thr_parent", createdAt: Date.now() });
    f.threads.dispatch(f.world.spawned[0]!.prompt, "thr_spawned_1");
    expect(recoverScheduledStarts(f.db)).toBe(0);
    await f.sweep();
    expect(f.start()).toMatchObject({ state: "launched", threadId: "thr_spawned_1", attached: true });
  });

  it("leaves a Spawn Gate start unknown: no marker, nothing is guessed from threads", async () => {
    const f = fixture();
    f.unknownStart();
    f.world.children.push({ id: "thr_maybe", parentThreadId: "thr_setter", createdAt: Date.now() });
    await f.sweep();
    expect((await f.info())!.state).toBe("unknown");
  });

  it("resolves an unknown start by hand and blocks a new start until then", async () => {
    const f = fixture();
    f.unknownStart();
    await expect(f.startNow()).rejects.toThrow(/resolve the previous start first/);
    await expect(f.call("resolveScheduledStart", { taskId: f.task.id, notLaunched: true, actor: "thr_stranger" })).rejects.toThrow(/Only the setter/);
    await f.call("resolveScheduledStart", { taskId: f.task.id, launchedThreadId: "thr_found", actor: "thr_setter" });
    expect(f.start()).toMatchObject({ state: "launched", threadId: "thr_found", attached: true });
    expect(f.comments("Start resolved by thr_setter: launched thr_found")).toHaveLength(1);
    // Not-launched frees the card for a new start; the manager and the owner may answer too.
    for (const actor of [MANAGER, "owner"]) {
      const g = fixture();
      g.unknownStart();
      await g.call("resolveScheduledStart", { taskId: g.task.id, notLaunched: true, actor });
      expect((await g.startNow()).scheduledStart.state).toBe("launched");
    }
  });
});

describe("recording and reading", () => {
  it("rolls back the state, the comment and the notice together", async () => {
    const f = fixture();
    const claimed = claimManualStart(f.db, { taskId: f.task.id, launch: { mode: "spawn_gate", args: [] }, setter: "thr_setter", parentThreadId: "thr_setter" });
    const before = f.comments("%").length;
    f.db.exec("CREATE TRIGGER boom BEFORE INSERT ON scheduled_start_notices BEGIN SELECT RAISE(ABORT, 'injected'); END");
    expect(() => recordOutcome(f.db, claimed.id, "launching", { state: "refused", error: "nope" })).toThrow(/injected/);
    expect((await f.info())!.state).toBe("launching");
    expect(f.comments("%")).toHaveLength(before);
    // The notice insert is what failed: nothing was left behind for a sweep to deliver.
    f.db.exec("DROP TRIGGER boom");
    await f.sweep();
    expect(f.to("thr_setter")).toEqual([]);
    expect((await f.info())!.state).toBe("launching");
  });

  it("exposes the start in the card meta", async () => {
    const f = fixture();
    f.unknownStart();
    const meta = (await f.call("listTaskCardMeta", { taskIds: [f.task.id] })).metadata[0];
    expect(meta.scheduledStart).toMatchObject({ mode: "spawn_gate", state: "unknown", setter: "thr_setter" });
    expect((await f.call("getScheduledStart", { taskId: f.task.id })).scheduledStart).toMatchObject({ state: "unknown" });
  });

  it("answers a check with the builder's refusal inline, and reports the policy-read error in the options", async () => {
    const f = fixture();
    f.world.start = async () => { throw rpcError("handler_error", 'builder.py exited 1: {"reasonCode":"no_scope"}'); };
    expect(await f.call("checkScheduledStart", { taskId: f.task.id, launch: f.gate, actor: "owner" })).toMatchObject({ ok: false, reasonCode: "no_scope" });
    f.world.start = undefined;
    expect(await f.call("checkScheduledStart", { taskId: f.task.id, launch: f.gate, actor: "owner" })).toMatchObject({ ok: true, mode: "spawn_gate" });
    expect(await f.call("scheduleOptions", { projectId: f.tracker.id })).toMatchObject({ mode: "spawn_gate", defaultArgs: "--card {key} --role impl" });
    f.world.configFail = true;
    expect(await f.call("scheduleOptions", { projectId: f.tracker.id })).toMatchObject({ mode: null, error: expect.stringContaining("could not read") });
  });
});
