import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportProject, importProject, readProjectArchive } from "../archive";
import { PLAN_TASK_MAX_BYTES, TASK_MAX_BYTES } from "../archive/paging";
import { createUlid } from "../db/store";
import { createGitSyncStore } from "../git-sync/store";
import { prLinkSchema } from "../shared/git-sync";
import { createPlanStore } from "../plans/store";
import type { StaffingOutcomeV2 } from "../shared/staffing-v2";
import { captureStaffingProject, restoreStaffing, staffingRecordProblem, type ArchiveStaffing } from "./archive";
import { fixture, fixtures, INPUTS, LEAD, MANAGER, OTHER, PLANNER, rpcError } from "./fixture";
import { STAFFING_TOOL } from "./index";

afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });
type Fixture = ReturnType<typeof fixture>;
const REASON = "The executor handed off unfinished work at a commit";
const refusal = (attemptId: string, reasonCode = "profile_invalid") => ({ attemptId, status: "refused", reasonCode, message: "The profile's model is gone." }) as never;
const held = (attemptId: string, reasonCode: string) => ({ attemptId, status: "held", reasonCode, message: "The project is at its limit." }) as never;

/** What the host says about each thread: live unless named. */
const host = (f: Fixture, states: Record<string, "archived" | "deleted" | "missing" | "error">) =>
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    const state = states[threadId];
    if (state === "missing") throw rpcError("thread_not_found", "gone");
    if (state === "error") throw rpcError("handler_error", "host down");
    return { id: threadId, status: "idle", archivedAt: state === "archived" ? 1 : null, deletedAt: state === "deleted" ? 1 : null, parentThreadId: null, projectId: "proj_example", title: "t" } as never;
  });
/** The executor role of the newest round as the owner's Staffing tab shows it. */
const executor = (f: Fixture) => f.service.view(f.task.id).rounds.flatMap((round) => round.roles).filter((role) => role.role === "executor").at(-1)!;
const revision = (f: Fixture) => executor(f).revision;
const lastLaunch = (f: Fixture) => ({ attempt_id: executor(f).launch!.attemptId, thread_id: executor(f).launch!.threadId });
const ask = (f: Fixture, extra: Record<string, unknown> = {}, caller = LEAD) =>
  f.act(caller, { action: "successor", key: f.task.key, role: "executor", reason: REASON, expectedRevision: revision(f), previousAttemptId: lastLaunch(f).attempt_id, inputs: { task: "Continue the handed-off work" }, ...extra });
const detach = (f: Fixture, thread = "thr_child") => f.db.prepare("DELETE FROM task_threads WHERE thread_id=?").run(thread);
const states = (f: Fixture) => f.attempts().map((attempt) => attempt.state);
/** The stored launch records. Kept raw: the archive tests count them on an imported database, where the live Staffing view of the fixture card is not the card under test. */
const launchCount = (f: Fixture) => f.db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM staffing_launches").get()!.n;

/** A v1 round whose executor started `thr_child` (attached, live) with a confirmed attachment. */
async function started(attachment: "pending" | "confirmed" | "unconfirmed" = "confirmed", archive = false) {
  const f = fixture();
  if (archive) archiveFiles(f);
  await f.ready();
  f.world.answer = (attemptId) => f.started(attemptId, "thr_child", { attachment });
  await f.agreeOn("standard");
  await f.sweep();
  f.world.answer = (attemptId) => f.started(attemptId, "thr_successor");
  f.attach("thr_child", "executor");
  expect(states(f)).toEqual(["started"]);
  return f;
}

describe("successor for a started role (v1)", () => {
  it("starts a logged successor after the session detaches, and the log keeps both starts", async () => {
    const f = await started();
    detach(f);
    const first = lastLaunch(f).attempt_id;
    const text = (await ask(f)).text;
    expect(text).toMatch(/successor thr_successor started/);
    expect(states(f)).toEqual(["started", "started"]);
    expect(f.world.calls.map((call) => call.method)).toEqual(["staffing.start.v1", "staffing.emergency.start.v1"]);
    const second = f.attempts()[1];
    expect(second.kind).toBe("emergency");
    expect(JSON.parse(f.bindings()[1]!.binding)).toMatchObject({ kind: "emergency", actorThreadId: LEAD, reason: REASON, selection: { kind: "profile", profileKey: "standard" }, builderInputs: { task: "Continue the handed-off work" } });
    expect(f.events("successor_requested")).toHaveLength(1);
    expect(f.events("successor_requested")[0]!.data).toMatchObject({ attemptId: second.attempt_id, previousAttemptId: first, previousThreadId: "thr_child", reason: REASON, acting: false, staleAttachment: false });
    expect(f.events("emergency_requested")).toHaveLength(0);
    expect(f.events("started").map((event) => event.data.threadId)).toEqual(["thr_child", "thr_successor"]);
    expect(launchCount(f)).toBe(2);
    expect(executor(f).state).toBe("started");
    await f.sweep();
    expect(f.sentTo(MANAGER).filter((message) => /Successor start/.test(message))).toHaveLength(1);
    const view = await f.call("getStaffing", { taskId: f.task.id });
    expect(view.rounds[0]!.roles[0]!.launch).toMatchObject({ threadId: "thr_successor", successorOf: { previousAttemptId: first, previousThreadId: "thr_child", reason: REASON } });
    expect(view.rounds[0]!.roles[0]!.attempts.map((attempt: { attemptId: string }) => attempt.attemptId)).toContain(second.attempt_id);
    const log = JSON.parse((await f.run(["staffing", "log", f.task.key, "--json"])).stdout);
    expect(log.rounds[0].events.map((event: { kind: string }) => event.kind)).toContain("successor_requested");
    expect((await f.run(["staffing", "log", f.task.key])).stdout).toMatch(/successor_requested/);
    expect((await f.run(["staffing", "show", f.task.key])).stdout).toMatch(/successor of thr_child/);
    // Nothing starts a third session beside the role's current one.
    await f.sweep();
    expect(f.world.calls).toHaveLength(2);
  });

  it("is refused while the previous session is attached and live, and says why", async () => {
    const f = await started();
    const result = await ask(f);
    expect(result.refused).toBe(true);
    expect(result.text).toMatch(/thr_child.*still attached.*exists on the host/);
    expect(f.attempts()).toHaveLength(1);
    expect(f.events("successor_requested")).toHaveLength(0);
    // A stopped or idle session that the host still has is the same: attached means attached.
    f.db.prepare("UPDATE task_threads SET live_status='completed'").run();
    expect((await ask(f)).text).toMatch(/still attached/);
    expect(f.world.calls).toHaveLength(1);
  });

  it("accepts the host's final state for a stale attachment, and only for that session", async () => {
    for (const final of ["archived", "deleted", "missing"] as const) {
      const f = await started();
      f.db.prepare("UPDATE task_threads SET live_status='working'").run();
      host(f, { thr_child: final });
      await ask(f).then((result) => expect(result.refused).toBe(false));
      expect(f.events("successor_requested")[0]!.data).toMatchObject({ staleAttachment: true });
    }
    // Another live session already holds the role: the stale one is passed, the other is not.
    const g = await started();
    host(g, { thr_child: "archived" });
    g.attach("thr_other_executor", "executor", g.task.id, "working");
    const result = await ask(g);
    expect(result.refused).toBe(true);
    expect(result.text).toMatch(/role_filled.*thr_other_executor/);
    expect(g.attempts()).toHaveLength(1);
  });

  it("does not take a failed host read for a gone session", async () => {
    const f = await started();
    host(f, { thr_child: "error" });
    const result = await ask(f);
    expect(result.refused).toBe(true);
    expect(result.text).toMatch(/did not say whether thr_child still exists/);
    expect(f.attempts()).toHaveLength(1);
    // A detached session needs no host answer: the card already says it is not attached.
    detach(f);
    expect((await ask(f)).refused).toBe(false);
  });

  it("belongs to the current lead (the manager only without one) and to a started role with fresh data", async () => {
    const f = await started();
    detach(f);
    for (const caller of [PLANNER, OTHER, MANAGER]) expect((await ask(f, {}, caller)).refused).toBe(true);
    expect((await ask(f, { expectedRevision: revision(f) + 1 })).text).toMatch(/changed \(revision/);
    expect((await ask(f, { previousAttemptId: "attempt-not-the-last" })).text).toMatch(/last confirmed launch of executor is attempt/);
    expect((await ask(f, { reason: "   " })).refused).toBe(true);
    expect(f.attempts()).toHaveLength(1);
    f.db.prepare("DELETE FROM task_threads WHERE thread_id=?").run(LEAD);
    await ask(f, {}, MANAGER).then((result) => expect(result.refused).toBe(false));
    expect(f.events("successor_requested")[0]!.data).toMatchObject({ acting: true });

    const waiting = fixture();
    await waiting.ready();
    await waiting.ok(LEAD, { action: "declare", key: waiting.task.key, roles: [{ role: "executor", reason: "Work" }] });
    expect((await waiting.act(LEAD, { action: "successor", key: waiting.task.key, role: "executor", reason: REASON, expectedRevision: 1, previousAttemptId: "x", inputs: INPUTS })).text).toMatch(/waiting, not started/);
  });

  it("holds for the plan's approval and the other gates like any start", async () => {
    const f = await started();
    detach(f);
    f.plan("in_review");
    const result = await ask(f);
    expect(result.text).toMatch(/plan_not_approved/);
    expect(f.attempts()).toHaveLength(1);
    f.plan();
    f.db.prepare("INSERT INTO task_dependencies(task_id, blocking_task_id) VALUES (?, ?)").run(f.task.id, f.card("Predecessor", "todo").id);
    expect((await ask(f)).text).toMatch(/dependency_blocked/);
    expect(f.attempts()).toHaveLength(1);
  });

  it("makes one start for two simultaneous calls and refuses a repeat with the old launch id", async () => {
    const f = await started();
    detach(f);
    const previous = lastLaunch(f).attempt_id;
    const [one, two] = await Promise.all([ask(f), ask(f)]);
    expect([one.refused, two.refused].sort()).toEqual([false, true]);
    expect(launchCount(f)).toBe(2);
    expect(f.world.calls.filter((call) => call.method === "staffing.emergency.start.v1")).toHaveLength(1);
    const again = await ask(f, { previousAttemptId: previous, expectedRevision: revision(f) });
    expect(again.text).toMatch(/last confirmed launch of executor is attempt/);
    expect(launchCount(f)).toBe(2);
  });

  it("names a refusal and the way to repeat it, keeps the original start, and allows a fresh request", async () => {
    const f = await started();
    detach(f);
    f.world.answer = (attemptId) => refusal(attemptId);
    const result = await ask(f);
    expect(result.refused).toBe(false);
    expect(result.text).toMatch(/successor start was refused before anything started \(profile_invalid\).*successor again/);
    await f.sweep();
    expect(states(f)).toEqual(["started", "refused"]);
    expect(launchCount(f)).toBe(1);
    expect(f.sentTo(LEAD).filter((text) => /successor start of the executor role/.test(text) && /previousAttemptId/.test(text))).toHaveLength(1);
    // A start Spawn Gate never confirmed is not history to export: the log keeps it locally, the archive does not.
    expect(captureStaffingProject(f.db, f.project.id).get(f.task.id)!.events.map((event) => event.kind)).not.toContain("successor_requested");
    f.world.answer = (attemptId) => f.started(attemptId, "thr_successor");
    await ask(f).then((next) => expect(next.refused).toBe(false));
    expect(states(f)).toEqual(["started", "refused", "started"]);
    expect(launchCount(f)).toBe(2);
  });

  it("tells a held start's barrier, keeps one attempt id, and starts it when the barrier clears", async () => {
    const f = await started();
    detach(f);
    f.world.answer = (attemptId) => held(attemptId, "project_active_card_limit");
    const result = await ask(f);
    expect(result.text).toMatch(/successor start is held \(project_active_card_limit\).*asked again when the barrier clears.*do not call successor again/);
    expect(states(f)).toEqual(["started", "cap_held"]);
    expect((await ask(f)).text).toMatch(/already in flight or held.*nothing to repeat/);
    await f.sweep();
    expect(f.sentTo(LEAD).filter((text) => /successor start of the executor role.*held \(project_active_card_limit\)/.test(text))).toHaveLength(1);
    f.world.answer = (attemptId) => f.started(attemptId, "thr_successor");
    await f.sweep();
    expect(states(f)).toEqual(["started", "started"]);
    const calls = f.world.calls.filter((call) => call.method === "staffing.emergency.start.v1");
    expect(new Set(calls.map((call) => call.attemptId)).size).toBe(1);
    expect(launchCount(f)).toBe(2);
  });

  it("asks for aboveDefaultReason through a new successor call when the selection needs one", async () => {
    const f = await started();
    detach(f);
    f.world.answer = (attemptId) => held(attemptId, "above_default_reason_required");
    await ask(f);
    await f.sweep();
    expect(states(f)).toEqual(["started", "reason_held"]);
    expect(f.sentTo(LEAD).filter((text) => /successor start on .* was held.*successor again with aboveDefaultReason/.test(text))).toHaveLength(1);
    f.world.answer = (attemptId) => f.started(attemptId, "thr_successor");
    await ask(f, { aboveDefaultReason: "The handed-off work needs the stronger model" }).then((next) => expect(next.refused).toBe(false));
    expect(launchCount(f)).toBe(2);
  });

  it("reconciles a lost answer by the original attempt id and never starts a second session", async () => {
    const f = await started();
    detach(f);
    let lost = true;
    f.world.answer = (attemptId) => { if (lost) { lost = false; throw new Error("socket closed"); } return f.started(attemptId, "thr_successor"); };
    const result = await ask(f);
    expect(result.text).toMatch(/held pending a ready claim.*do not call successor again/);
    await f.sweep();
    expect(states(f)).toEqual(["started", "started"]);
    const calls = f.world.calls.filter((call) => call.method === "staffing.emergency.start.v1");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.attemptId).toBe(calls[1]!.attemptId);
    expect(launchCount(f)).toBe(2);
  });

  it("reports an unknown outcome as a successor one, to the manager, and starts nothing more", async () => {
    const f = await started();
    detach(f);
    f.world.answer = (attemptId) => ({ attemptId, status: "unknown", message: "The host did not answer." }) as never;
    const result = await ask(f);
    expect(result.text).toMatch(/successor outcome is unknown.*reconciles attempt .* by that id/);
    await f.sweep();
    expect(f.sentTo(MANAGER).filter((text) => /successor start of the executor role.*unknown outcome/.test(text))).toHaveLength(1);
    expect((await ask(f)).text).toMatch(/unknown outcome: reconcile it first/);
    expect(f.world.calls.filter((call) => call.method === "staffing.emergency.start.v1")).toHaveLength(1);
  });

  it("stays held while Spawn Gate is down and does not bypass admission", async () => {
    const f = await started();
    detach(f);
    f.world.gateInstalled = false;
    const result = await ask(f);
    expect(result.text).toMatch(/Spawn Gate is not reachable, so the successor start is held/);
    expect(states(f)).toEqual(["started", "offline_held"]);
    expect(launchCount(f)).toBe(1);
    await f.sweep();
    expect(f.sentTo(MANAGER).filter((text) => /successor start of the executor role.*held: Spawn Gate is not reachable/.test(text))).toHaveLength(1);
    f.world.gateInstalled = true;
    await ask(f).then((next) => expect(next.refused).toBe(false));
    expect(launchCount(f)).toBe(2);
  });

  it.each(["pending", "unconfirmed"] as const)("clears a detached %s predecessor only after the host confirms it gone: refusal, archive, reconcile, start", async (attachment) => {
    const f = await started(attachment);
    detach(f);
    const first = await ask(f);
    expect(first.refused).toBe(true);
    expect(first.text).toMatch(new RegExp(`thr_child was started for the executor role, but its attachment .* was never confirmed \\(${attachment}\\).*Archive it`));
    // Detaching alone changes nothing, however many passes run.
    await f.sweep();
    expect((await ask(f)).refused).toBe(true);
    // The lead archives the finished session; the next reconciliation by the host's state clears the barrier.
    host(f, { thr_child: "archived" });
    await f.sweep();
    expect((await ask(f)).refused).toBe(false);
    expect(states(f)).toEqual(["started", "started"]);
    expect(launchCount(f)).toBe(2);
  });

  it("keeps the barrier while launch evidence conflicts", async () => {
    const f = await started();
    detach(f);
    f.db.prepare("UPDATE staffing_attempts SET reason_code='receipt_conflict'").run();
    const result = await ask(f);
    expect(result.refused).toBe(true);
    expect(result.text).toMatch(/needs reconciliation/);
    expect(f.attempts()).toHaveLength(1);
  });

  it("marks only the successor: an ordinary emergency start carries no successor event", async () => {
    const f = fixture();
    await f.ready();
    f.world.answer = (attemptId, method) => (method === "staffing.start.v1" ? refusal(attemptId) : f.started(attemptId, "thr_manual"));
    await f.agreeOn("standard");
    await f.sweep();
    await f.ok(LEAD, { action: "emergency", key: f.task.key, role: "executor", reason: "The catalog entry is broken", profile: "light" });
    expect(f.events("emergency_requested")).toHaveLength(1);
    expect(f.events("successor_requested")).toHaveLength(0);
    expect((await f.act(LEAD, { action: "successor", key: f.task.key, role: "executor", reason: REASON, expectedRevision: revision(f), previousAttemptId: lastLaunch(f).attempt_id, inputs: INPUTS, profile: "light" })).refused).toBe(false);
  });
});

// --- Protocol v2 ---

const pair = { strength: "strong", effort: "high" };
const v2Started = (thread: string, attachment: "pending" | "confirmed" | "unconfirmed" = "confirmed") => (attemptId: string, claimDigest: string): StaffingOutcomeV2 => ({
  attemptId, claimDigest, status: "started", threadId: thread, attachment, catalogRevision: "v2-r1", selectionReason: "Fixture verified choice",
  actual: { tier: "strong", providerId: "codex", modelId: "model-a", effort: "high", familyKey: "strong-family", hostId: "host_fixture", environmentId: null },
});

/** The plan version an export needs and the file stubs; the plan is saved before the fixture's own plan row replaces its head. */
function archiveFiles(f: Fixture) {
  const plans = createPlanStore(f.db, f.store.tasks);
  if (!plans.head(f.task.id)) plans.save({ taskId: f.task.id, op: "replace", baseVersion: 0, body: "# Plan", summary: "Fixture", author: { kind: "person", name: "Owner", threadId: null } });
  f.harness.sdk.stub("files.read", async ({ path }) => { const bytes = await readFile(path); return { content: bytes.toString("base64"), contentEncoding: "base64", sizeBytes: bytes.length }; });
  f.harness.sdk.stub("files.write", async ({ path, content, contentEncoding }) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, Buffer.from(content, contentEncoding)); return { outcome: "written" }; });
  f.harness.sdk.stub("files.mkdir", async ({ path }) => { await mkdir(path, { recursive: true }); return { ok: true }; });
  f.harness.sdk.stub("files.move", async ({ sourcePath, destinationPath }) => { await rename(sourcePath, destinationPath); return { ok: true }; });
  f.harness.sdk.stub("files.remove", async ({ path }) => { await rm(path, { recursive: true, force: true }); return { ok: true }; });
  f.harness.sdk.stub("files.listPaths", async ({ path }) => ({
    paths: (await readdir(path, { recursive: true, withFileTypes: true }).catch((error) => { if (error.code === "ENOENT") return []; throw error; }))
      .map((item) => ({ path: join(item.parentPath, item.name), name: item.name, kind: item.isDirectory() ? "directory" : "file" })), truncated: false,
  }));
}

/** Unique attachment ids and a first approval, as an export reads them. */
function archiveReady(f: Fixture) {
  for (const { id } of f.store.tasks.listTaskThreads(f.task.id)) f.db.prepare("UPDATE task_threads SET id=? WHERE id=?").run(createUlid(), id);
  f.db.prepare("UPDATE task_plans SET first_approved_version=approved_version WHERE task_id=?").run(f.task.id);
}

async function startedV2(archive = false) {
  const f = fixture();
  if (archive) archiveFiles(f);
  await f.ready();
  f.world.v2 = true;
  f.world.profiles = [];
  await f.harness.callRpc("activateStaffingV2", { projectId: f.project.id, archiveV39Ready: true });
  f.world.v2Answer = (attemptId, digest) => v2Started("thr_child")(attemptId, digest);
  await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Implementation" }] });
  await f.ok(LEAD, { action: "propose", key: f.task.key, role: "executor", pair, reason: "Implementation", inputs: INPUTS });
  await f.ok(PLANNER, { action: "propose", key: f.task.key, role: "executor", pair, reason: "Implementation" });
  await f.sweep();
  f.world.v2Answer = (attemptId, digest) => v2Started("thr_successor")(attemptId, digest);
  f.attach("thr_child", "executor");
  expect(states(f)).toEqual(["started"]);
  return f;
}

describe("successor for a started role (v2)", () => {
  it("starts through the v2 manual transport with the agreed pair and keeps both receipts", async () => {
    const f = await startedV2();
    expect((await ask(f)).refused).toBe(true);
    detach(f);
    await ask(f).then((result) => expect(result.text).toMatch(/successor thr_successor started/));
    expect(f.world.calls.map((call) => call.method)).toEqual(["staffing.start.v2", "staffing.emergency.start.v2"]);
    expect(JSON.parse(f.bindings()[1]!.binding).selection).toEqual({ kind: "pair", ...pair });
    expect(f.events("successor_requested")[0]!.data).toMatchObject({ previousThreadId: "thr_child", reason: REASON });
    expect(f.bindings().map((attempt) => attempt.receipt !== null)).toEqual([true, true]);
    expect(launchCount(f)).toBe(2);
    await f.sweep();
    expect(f.world.calls).toHaveLength(2);
  });

  it("refuses the claim when the replaced session is attached again before Spawn Gate reads it, without a second launch", async () => {
    const f = await startedV2();
    detach(f);
    f.world.beforeV2Claim = () => f.attach("thr_child", "executor");
    const result = await ask(f);
    expect(result.text).toMatch(/refused before anything started/);
    expect(launchCount(f)).toBe(1);
    f.world.beforeV2Claim = undefined;
  });

  it("holds the claim when the lead changes between the request and the claim", async () => {
    const f = await startedV2();
    detach(f);
    f.world.beforeV2Claim = () => { f.db.prepare("DELETE FROM task_threads WHERE thread_id=?").run(LEAD); f.attach("thr_new_lead", "lead"); };
    const result = await ask(f);
    expect(result.text).toMatch(/refused before anything started|held pending/);
    expect(launchCount(f)).toBe(1);
  });

  it("keeps v39 flag and archive rules at v41, round-trips the chain, and pages with recordVersion 41", async () => {
    const f = await startedV2(true);
    const root = await mkdtemp(join(tmpdir(), "staffing-successor-"));
    try {
      detach(f);
      await ask(f);
      archiveReady(f);
      await expect(exportProject(f.bb, f.store, f.project.id, join(root, "out"))).rejects.toThrow(/--staffing-v2/);
      await exportProject(f.bb, f.store, f.project.id, join(root, "out"), undefined, { staffingV2: true });
      const archive = await readProjectArchive(f.bb, undefined, join(root, "out"));
      expect(archive.manifest.version).toBe(41);
      const staffing = archive.records.find((record) => record.task.id === f.task.id)!.staffing!;
      expect(staffing.launches).toHaveLength(2);
      expect(staffing.events.filter((event) => event.kind === "successor_requested")).toHaveLength(1);
      expect(Object.keys(staffing.events.find((event) => event.kind === "successor_requested")!.data).sort()).toEqual(["attemptId", "previousAttemptId", "previousThreadId", "reason"]);
      const target = fixture();
      archiveFiles(target);
      target.db.prepare("UPDATE projects SET prefix='OTHER'").run();
      await importProject(target.bb, target.store, join(root, "out"), false);
      expect(target.attempts()).toHaveLength(0);
      expect(launchCount(target)).toBe(2);
      const restored = captureStaffingProject(target.db, f.project.id).get(f.task.id)!;
      // Imported history has no active round: the open one comes back closed, and nothing else changes.
      expect(restored).toEqual({ ...staffing, rounds: staffing.rounds.map((round) => ({ ...round, state: "closed" })) });
      // A record above the ordinary limit pages the manifest as v40 with the record version 41.
      f.store.tasks.createComment({ taskId: f.task.id, kind: "system", body: "Fixture comment", authorName: "Work Board" });
      f.db.prepare("UPDATE comments SET body=? WHERE task_id=?").run("t".repeat(TASK_MAX_BYTES), f.task.id);
      await expect(exportProject(f.bb, f.store, f.project.id, join(root, "big"), undefined, { staffingV2: true })).rejects.toThrow(/v41 record .* exceeds the task size limit/);
      await exportProject(f.bb, f.store, f.project.id, join(root, "big"), undefined, { staffingV2: true, pageLargeTaskRecords: true });
      expect(JSON.parse(await readFile(join(root, "big", "project.json"), "utf8"))).toMatchObject({ version: 40, recordVersion: 41 });
      expect((await readProjectArchive(f.bb, undefined, join(root, "big"))).manifest.version).toBe(41);
    } finally { await rm(root, { force: true, recursive: true }); }
  });
});

describe("successor archive records", () => {
  it("writes v41 only for a chain, v38 before it, and v1 data needs no flag", async () => {
    const f = await started("confirmed", true);
    const root = await mkdtemp(join(tmpdir(), "staffing-successor-"));
    try {
      archiveReady(f);
      await exportProject(f.bb, f.store, f.project.id, join(root, "before"));
      expect((await readProjectArchive(f.bb, undefined, join(root, "before"))).manifest.version).toBe(38);
      detach(f);
      await ask(f);
      await exportProject(f.bb, f.store, f.project.id, join(root, "after"));
      expect((await readProjectArchive(f.bb, undefined, join(root, "after"))).manifest.version).toBe(41);
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("rejects a broken, branched, cyclic or mismatched chain, and several launches without a link", async () => {
    const f = await started();
    detach(f);
    await ask(f);
    const good = captureStaffingProject(f.db, f.project.id).get(f.task.id)!;
    expect(staffingRecordProblem(good)).toBeUndefined();
    const copy = () => structuredClone(good) as ArchiveStaffing;
    const link = (staffing: ArchiveStaffing) => staffing.events.find((event) => event.kind === "successor_requested")! as Extract<ArchiveStaffing["events"][number], { kind: "successor_requested" }>;
    const [a, b] = good.launches;

    const broken = copy();
    broken.events = broken.events.filter((event) => event.kind !== "successor_requested");
    expect(staffingRecordProblem(broken)).toMatch(/without exactly one launch/);

    const wrongThread = copy();
    link(wrongThread).data.previousThreadId = "thr_someone_else";
    expect(staffingRecordProblem(wrongThread)).toMatch(/session other than the one its previous launch started/);

    const self = copy();
    link(self).data.previousAttemptId = b!.attemptId;
    expect(staffingRecordProblem(self)).toMatch(/one launch twice/);

    const unknown = copy();
    link(unknown).data.previousAttemptId = "attempt-not-a-launch";
    expect(staffingRecordProblem(unknown)).toMatch(/not a confirmed launch/);

    // A third launch joined to the first as well: the first would have two successors.
    const branched = copy();
    const c = { ...b!, attemptId: "attempt-third", threadId: "thr_third" };
    branched.launches.push(c);
    branched.events.push({ ...link(branched), data: { ...link(branched).data, attemptId: c.attemptId } });
    expect(staffingRecordProblem(branched)).toMatch(/more than one successor/);

    // Three launches in a ring have no first one.
    const ring = copy();
    ring.launches.push(c);
    const first = link(ring);
    ring.events.push({ ...first, data: { attemptId: c.attemptId, previousAttemptId: b!.attemptId, previousThreadId: b!.threadId, reason: REASON } });
    ring.events.push({ ...first, data: { attemptId: a!.attemptId, previousAttemptId: c.attemptId, previousThreadId: c.threadId, reason: REASON } });
    expect(staffingRecordProblem(ring)).toMatch(/not joined into one chain/);

    // Joined to a launch of another round or role.
    const crossRole = copy();
    crossRole.launches[0] = { ...a!, role: "qa" };
    expect(staffingRecordProblem(crossRole)).toBeDefined();

    // Two successors of one predecessor are two chains' worth of links on one launch.
    const twice = copy();
    twice.launches.push(c);
    twice.events.push({ ...link(twice), data: { ...link(twice).data, attemptId: c.attemptId } });
    expect(staffingRecordProblem(twice)).toMatch(/more than one successor|more than one predecessor/);
  });
});

describe("v41 export acceptance on a v1 tracker", () => {
  const prFields = (pullRequests: { repository: string; role: string; confirmed: boolean; excluded: boolean; number: number; part: string | null }[] | undefined) =>
    (pullRequests ?? []).map(({ repository, role, confirmed, excluded, number, part }) => ({ repository, role, confirmed, excluded, number, part })).sort((a, b) => a.number - b.number);
  const seedLinks = (f: Fixture) => {
    const at = "2026-11-05T00:00:00.000Z";
    for (const link of [{ number: 7, role: "delivers", part: "1/2", confirmed: true, excluded: false }, { number: 8, role: "related", part: null, confirmed: false, excluded: true }])
      createGitSyncStore(f.db).saveLink(prLinkSchema.parse({ taskId: f.task.id, repository: "org/repo", url: `https://github.com/org/repo/pull/${link.number}`, source: "manual", createdAt: at, updatedAt: at, ...link }));
  };

  it("writes v41 through the ordinary entry point with no flag, keeps task files and the receipt count, and keeps the PR projection", async () => {
    const f = await started("confirmed", true);
    seedLinks(f);
    archiveReady(f);
    const root = await mkdtemp(join(tmpdir(), "staffing-successor-"));
    try {
      const recordsOf = async (dir: string) => (await readProjectArchive(f.bb, undefined, dir)).records.find((record) => record.task.id === f.task.id)!;
      await exportProject(f.bb, f.store, f.project.id, join(root, "before"));
      const before = prFields((await recordsOf(join(root, "before"))).pullRequests);
      expect(before).toEqual([
        { repository: "org/repo", role: "delivers", confirmed: true, excluded: false, number: 7, part: "1/2" },
        { repository: "org/repo", role: "related", confirmed: false, excluded: true, number: 8, part: null },
      ]);
      detach(f);
      await ask(f);
      const receipt = await exportProject(f.bb, f.store, f.project.id, join(root, "after"));
      expect((await readProjectArchive(f.bb, undefined, join(root, "after"))).manifest.version).toBe(41);
      const files = (await readdir(join(root, "after", "tasks"))).filter((name) => name.endsWith(".json"));
      expect(files).toContain(`${f.task.id}.json`);
      expect(receipt.tasks).toBe(files.length);
      expect(await readdir(join(root, "after"))).not.toContain("task-pages");
      expect(prFields((await recordsOf(join(root, "after"))).pullRequests)).toEqual(before);
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("keeps v38 sizes for a v1-only chain: oversized ordinary and plan-bearing records export and import with no flag, unpaged, and paging stays opt-in", async () => {
    const f = await started("confirmed", true);
    const other = f.store.tasks.createTask({ projectId: f.project.id, title: "Other card" });
    for (const id of [f.task.id, other.id]) f.store.tasks.createComment({ taskId: id, kind: "system", body: "Fixture comment", authorName: "Work Board" });
    archiveReady(f);
    const root = await mkdtemp(join(tmpdir(), "staffing-successor-"));
    try {
      detach(f);
      await ask(f);
      // The successor card is plan-bearing and just above the ordinary limit; the other card is above the 8 MiB whole-record limit.
      f.db.prepare("UPDATE comments SET body=? WHERE task_id=?").run("note ".repeat(TASK_MAX_BYTES / 5 + 1), f.task.id);
      f.db.prepare("UPDATE comments SET body=? WHERE task_id=?").run("note ".repeat(PLAN_TASK_MAX_BYTES / 5 + 1), other.id);
      const receipt = await exportProject(f.bb, f.store, f.project.id, join(root, "big"));
      const files = (await readdir(join(root, "big", "tasks"))).filter((name) => name.endsWith(".json"));
      expect(receipt.tasks).toBe(files.length);
      expect(await readdir(join(root, "big"))).not.toContain("task-pages");
      const manifest = JSON.parse(await readFile(join(root, "big", "project.json"), "utf8"));
      expect(manifest.version).toBe(41);
      expect(manifest.recordVersion).toBeUndefined();
      expect((await readFile(join(root, "big", "tasks", `${other.id}.json`))).length).toBeGreaterThan(PLAN_TASK_MAX_BYTES);
      const archive = await readProjectArchive(f.bb, undefined, join(root, "big"));
      expect(archive.records).toHaveLength(files.length);
      expect(archive.records.find((record) => record.task.id === f.task.id)!.staffing!.launches).toHaveLength(2);
      const target = fixture();
      archiveFiles(target);
      target.db.prepare("UPDATE projects SET prefix='OTHER'").run();
      await importProject(target.bb, target.store, join(root, "big"), false);
      expect(launchCount(target)).toBe(2);
      // Paging stays opt-in and moves the same records to v40 with recordVersion 41.
      await exportProject(f.bb, f.store, f.project.id, join(root, "paged"), undefined, { pageLargeTaskRecords: true });
      expect(JSON.parse(await readFile(join(root, "paged", "project.json"), "utf8"))).toMatchObject({ version: 40, recordVersion: 41 });
      expect((await readProjectArchive(f.bb, undefined, join(root, "paged"))).manifest.version).toBe(41);
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("keeps the ceilings and the flag once the tracker also holds staffing v2 history, for export and for reading", async () => {
    const f = await startedV2(true);
    const other = f.store.tasks.createTask({ projectId: f.project.id, title: "Other card" });
    f.store.tasks.createComment({ taskId: other.id, kind: "system", body: "Fixture comment", authorName: "Work Board" });
    archiveReady(f);
    const root = await mkdtemp(join(tmpdir(), "staffing-successor-"));
    try {
      detach(f);
      await ask(f);
      await expect(exportProject(f.bb, f.store, f.project.id, join(root, "none"))).rejects.toThrow(/--staffing-v2/);
      await exportProject(f.bb, f.store, f.project.id, join(root, "small"), undefined, { staffingV2: true });
      // An oversized task other than the successor card is checked too.
      const path = join(root, "small", "tasks", `${other.id}.json`);
      await writeFile(path, (await readFile(path, "utf8")).replace("Fixture comment", "t".repeat(TASK_MAX_BYTES)));
      await expect(readProjectArchive(f.bb, undefined, join(root, "small"))).rejects.toThrow(/Archive v41 task exceeds its size limit/);
      f.db.prepare("UPDATE comments SET body=? WHERE task_id=?").run("t".repeat(TASK_MAX_BYTES), other.id);
      await expect(exportProject(f.bb, f.store, f.project.id, join(root, "big"), undefined, { staffingV2: true })).rejects.toThrow(/v41 record .* exceeds the task size limit/);
    } finally { await rm(root, { force: true, recursive: true }); }
  });
});

describe("review fixes", () => {
  it("ends a held successor when the replaced session is attached again, in v1, so detaching it later never revives it", async () => {
    const f = await started();
    detach(f);
    f.world.answer = (attemptId) => held(attemptId, "project_active_card_limit");
    await ask(f);
    expect(states(f)).toEqual(["started", "cap_held"]);
    f.attach("thr_child", "executor");
    f.db.prepare("UPDATE task_threads SET attached_at='2030-01-01T00:00:00.000Z' WHERE thread_id='thr_child'").run();
    f.world.answer = (attemptId) => f.started(attemptId, "thr_successor");
    await f.sweep();
    expect(states(f)).toEqual(["started", "superseded"]);
    detach(f);
    await f.sweep();
    expect(states(f)).toEqual(["started", "superseded"]);
    expect(launchCount(f)).toBe(1);
    // The lead asks again with current data and that one starts.
    await ask(f).then((next) => expect(next.refused).toBe(false));
    expect(states(f)).toEqual(["started", "superseded", "started"]);
  });

  it("passes a stale attachment only while it is the one the request saw", async () => {
    const f = await started();
    f.db.prepare("UPDATE task_threads SET live_status='working' WHERE thread_id='thr_child'").run();
    host(f, { thr_child: "archived" });
    f.world.answer = (attemptId) => held(attemptId, "project_active_card_limit");
    await ask(f);
    expect(states(f)).toEqual(["started", "cap_held"]);
    f.world.answer = (attemptId) => f.started(attemptId, "thr_successor");
    await f.sweep();
    expect(states(f)).toEqual(["started", "started"]);
    // The same stale row, replaced by another attachment while held, ends the request.
    const g = await started();
    g.db.prepare("UPDATE task_threads SET live_status='working' WHERE thread_id='thr_child'").run();
    host(g, { thr_child: "archived" });
    g.world.answer = (attemptId) => held(attemptId, "project_active_card_limit");
    await ask(g);
    g.db.prepare("UPDATE task_threads SET attached_at='2030-01-01T00:00:00.000Z' WHERE thread_id='thr_child'").run();
    g.world.answer = (attemptId) => g.started(attemptId, "thr_successor");
    await g.sweep();
    expect(states(g)).toEqual(["started", "superseded"]);
    expect(launchCount(g)).toBe(1);
  });

  it("ends a held v2 successor when the replaced session is attached again", async () => {
    const f = await startedV2();
    detach(f);
    f.world.v2Answer = (attemptId, claimDigest) => ({ attemptId, claimDigest, status: "held", reasonCode: "project_active_card_limit", message: "The project is at its limit." });
    await ask(f);
    expect(states(f)).toEqual(["started", "cap_held"]);
    f.attach("thr_child", "executor");
    f.world.v2Answer = (attemptId, digest) => v2Started("thr_successor")(attemptId, digest);
    await f.sweep();
    detach(f);
    await f.sweep();
    expect(states(f)).toEqual(["started", "superseded"]);
    expect(f.world.calls.filter((call) => call.method === "staffing.emergency.start.v2")).toHaveLength(1);
    expect(launchCount(f)).toBe(1);
  });

  it("restores the chain tail with successorOf from a v41 launch array that is reversed or ties in time", async () => {
    const f = await started();
    detach(f);
    await ask(f);
    const good = captureStaffingProject(f.db, f.project.id).get(f.task.id)!;
    const imported = structuredClone(good) as ArchiveStaffing;
    imported.launches.reverse();
    for (const entry of imported.launches) entry.createdAt = imported.launches[0]!.createdAt;
    expect(staffingRecordProblem(imported)).toBeUndefined();
    const target = fixture();
    restoreStaffing(target.db, target.task.id, imported);
    const launch = (await target.call("getStaffing", { taskId: target.task.id })).rounds[0]!.roles[0]!.launch;
    expect(launch).toMatchObject({ threadId: "thr_successor", successorOf: { previousThreadId: "thr_child", reason: REASON } });
    expect((await target.run(["staffing", "show", target.task.key])).stdout).toMatch(/started thr_successor .*successor of thr_child/);
  });

  describe("the successor's selection follows what the last launch actually used", () => {
    /** The automatic start was refused and the lead started `thr_child` by hand with another selection. */
    async function startedByHand(manual: Record<string, unknown>) {
      const f = fixture();
      await f.ready();
      f.world.answer = (attemptId, method) => (method === "staffing.start.v1" ? refusal(attemptId) : f.started(attemptId, "thr_child"));
      await f.agreeOn("standard");
      await f.sweep();
      await f.ok(LEAD, { action: "emergency", key: f.task.key, role: "executor", reason: "The catalog entry is broken", inputs: INPUTS, ...manual });
      f.attach("thr_child", "executor");
      detach(f);
      f.world.answer = (attemptId) => f.started(attemptId, "thr_successor");
      return f;
    }

    it("needs its own choice after a manual start with a different selection, though the role still holds the agreed one", async () => {
      const f = await startedByHand({ profile: "light" });
      const none = await ask(f);
      expect(none.refused).toBe(true);
      expect(none.text).toMatch(/did not use its agreed selection.*give a profile key, or all of providerId/);
      expect(f.attempts()).toHaveLength(2);
      await ask(f, { profile: "light" }).then((next) => expect(next.refused).toBe(false));
      expect(JSON.parse(f.bindings()[2]!.binding).selection).toEqual({ kind: "profile", profileKey: "light" });

      const explicit = await startedByHand({ providerId: "codex", modelId: "model-a", effort: "high" });
      expect((await ask(explicit)).refused).toBe(true);
      await ask(explicit, { providerId: "codex", modelId: "model-b", effort: "medium" }).then((next) => expect(next.refused).toBe(false));
      expect(JSON.parse(explicit.bindings()[2]!.binding).selection).toEqual({ kind: "explicit", providerId: "codex", modelId: "model-b", effort: "medium" });
    });

    it("needs its own choice when the role has no agreed selection, and accepts it with the manual-start checks", async () => {
      const f = await started();
      detach(f);
      f.db.prepare("UPDATE staffing_roles SET agreed_profile=NULL, agreed_pair=NULL").run();
      const none = await ask(f);
      expect(none.refused).toBe(true);
      expect(none.text).toMatch(/no agreed selection/);
      expect((await ask(f, { profile: "light", providerId: "codex", modelId: "m", effort: "high" })).text).toMatch(/not both/);
      expect((await ask(f, { providerId: "codex" })).text).toMatch(/all of providerId, modelId and effort/);
      expect(f.attempts()).toHaveLength(1);
      await ask(f, { profile: "light" }).then((next) => expect(next.refused).toBe(false));
      expect(JSON.parse(f.bindings()[1]!.binding).selection).toEqual({ kind: "profile", profileKey: "light" });
    });

    it("reuses the agreed selection after a manual start that happened to use it, and still accepts another one", async () => {
      const f = await startedByHand({ profile: "standard" });
      await ask(f).then((next) => expect(next.refused).toBe(false));
      expect(JSON.parse(f.bindings()[2].binding).selection).toEqual({ kind: "profile", profileKey: "standard" });
      const g = await startedByHand({ profile: "standard" });
      await ask(g, { profile: "light" }).then((next) => expect(next.refused).toBe(false));
      expect(JSON.parse(g.bindings()[2].binding).selection).toEqual({ kind: "profile", profileKey: "light" });
    });

    it("says which selection to pass, with a code, when the last launch did not use the agreed one", async () => {
      const f = await startedByHand({ profile: "light" });
      const none = await ask(f);
      expect(none.text).toMatch(/^\[selection_required\] .*give a profile key, or all of providerId/);
      expect(f.attempts()).toHaveLength(2);
    });
  });

  describe("a successor with another selection after an agreed start", () => {
    const agreedHeld = (f: Fixture) => (attemptId: string) => {
      const binding = JSON.parse(f.bindings().find((attempt) => attempt.attempt_id === attemptId)!.binding);
      return binding.aboveDefaultReason ? f.started(attemptId, "thr_successor") : held(attemptId, "above_default_reason_required");
    };

    it("starts a successor with another profile in the same round once the predecessor is archived, and logs the choice and the reason", async () => {
      const f = await started();
      host(f, { thr_child: "archived" });
      f.db.prepare("UPDATE task_threads SET live_status='working'").run();
      const first = lastLaunch(f).attempt_id;
      const text = (await ask(f, { profile: "light" })).text;
      expect(text).toMatch(/successor thr_successor started/);
      expect(states(f)).toEqual(["started", "started"]);
      expect(f.world.calls.map((call) => call.method)).toEqual(["staffing.start.v1", "staffing.emergency.start.v1"]);
      expect(JSON.parse(f.bindings()[1].binding)).toMatchObject({ kind: "emergency", reason: REASON, selection: { kind: "profile", profileKey: "light" } });
      expect(JSON.parse(f.bindings()[1].binding).aboveDefaultReason).toBeUndefined();
      expect(f.events("successor_requested")[0]!.data).toMatchObject({ previousAttemptId: first, reason: REASON, selection: { kind: "profile", profileKey: "light" }, staleAttachment: true });
      expect((await f.run(["staffing", "log", f.task.key])).stdout).toMatch(/successor_requested/);
      // The role's agreement stays in the history; a later call without a choice needs an explicit one, since the last launch did not use the agreement.
      expect(executor(f).effective).toMatchObject({ profile: "standard" });
      expect(f.service.view(f.task.id).rounds).toHaveLength(1);
      expect(executor(f).attempts).toHaveLength(2);
    });

    it("accepts an explicit provider, model and effort triple, and still repeats the agreed choice when none is given", async () => {
      const f = await started();
      detach(f);
      await ask(f, { providerId: "codex", modelId: "model-b", effort: "medium" }).then((next) => expect(next.refused).toBe(false));
      expect(JSON.parse(f.bindings()[1].binding).selection).toEqual({ kind: "explicit", providerId: "codex", modelId: "model-b", effort: "medium" });
      expect(f.events("successor_requested")[0]!.data).toMatchObject({ selection: { kind: "explicit", providerId: "codex", modelId: "model-b", effort: "medium" } });
      const g = await started();
      detach(g);
      await ask(g).then((next) => expect(next.refused).toBe(false));
      expect(JSON.parse(g.bindings()[1].binding).selection).toEqual({ kind: "profile", profileKey: "standard" });
    });

    it("starts a v2 successor with another pair or an explicit triple", async () => {
      const f = await startedV2();
      detach(f);
      await ask(f, { pair: { strength: "strong", effort: "medium" } }).then((next) => expect(next.text).toMatch(/successor thr_successor started/));
      expect(JSON.parse(f.bindings()[1].binding).selection).toEqual({ kind: "pair", strength: "strong", effort: "medium" });
      expect(f.events("successor_requested")[0]!.data).toMatchObject({ reason: REASON, selection: { kind: "pair", strength: "strong", effort: "medium" } });
      const g = await startedV2();
      detach(g);
      await ask(g, { providerId: "codex", modelId: "model-b", effort: "medium" }).then((next) => expect(next.refused).toBe(false));
      expect(JSON.parse(g.bindings()[1].binding).selection).toEqual({ kind: "explicit", providerId: "codex", modelId: "model-b", effort: "medium" });
    });

    it("needs a fresh aboveDefaultReason for a new choice above the default, even when the role saved one for its agreed choice", async () => {
      const f = await started();
      detach(f);
      f.db.prepare("UPDATE staffing_roles SET above_default_reason='Saved reason for the agreed choice'").run();
      f.world.answer = agreedHeld(f);
      const none = await ask(f, { profile: "strong" });
      expect(none.refused).toBe(false);
      expect(none.text).toMatch(/^\[above_default_reason_required\] /);
      expect(states(f)).toEqual(["started", "reason_held"]);
      expect(JSON.parse(f.bindings()[1].binding).aboveDefaultReason).toBeUndefined();
      expect(launchCount(f)).toBe(1);
      await ask(f, { profile: "strong", aboveDefaultReason: "The handed-off work needs the stronger model" }).then((next) => expect(next.text).toMatch(/successor thr_successor started/));
      expect(JSON.parse(f.bindings()[2].binding)).toMatchObject({ aboveDefaultReason: "The handed-off work needs the stronger model", selection: { kind: "profile", profileKey: "strong" } });
      // Repeating the agreed choice keeps the reason saved with it.
      const g = await started();
      detach(g);
      g.db.prepare("UPDATE staffing_roles SET above_default_reason='Saved reason for the agreed choice'").run();
      g.world.answer = agreedHeld(g);
      await ask(g).then((next) => expect(next.refused).toBe(false));
      expect(JSON.parse(g.bindings()[1].binding).aboveDefaultReason).toBe("Saved reason for the agreed choice");
    });
  });

  it("shows a held or unknown successor on a started role in the role summary, the plain show and the notice, with the ids the next call needs", async () => {
    const f = await started();
    detach(f);
    const previous = lastLaunch(f).attempt_id;
    f.world.answer = (attemptId) => held(attemptId, "project_active_card_limit");
    await ask(f);
    await f.sweep();
    const role = (await f.call("getStaffing", { taskId: f.task.id })).rounds[0]!.roles[0]!;
    expect(role.hold).toMatchObject({ code: "project_active_card_limit", message: expect.stringMatching(/Successor start cap held/) });
    const shown = (await f.run(["staffing", "show", f.task.key])).stdout;
    expect(shown).toMatch(/\[r\d+\] started/);
    expect(shown).toMatch(/held: project_active_card_limit/);
    expect(shown).toContain(`launch attempt ${previous}`);
    expect(f.sentTo(LEAD).filter((text) => /successor start of the executor role.*bb work-board staffing show/.test(text))).toHaveLength(1);
    f.world.answer = (attemptId) => ({ attemptId, status: "refused", reasonCode: "profile_invalid", message: "The profile's model is gone." }) as never;
    await f.sweep();
    expect((await f.call("getStaffing", { taskId: f.task.id })).rounds[0]!.roles[0]!.hold).toMatchObject({ code: "profile_invalid", message: expect.stringMatching(/Successor start refused/) });
    await f.sweep();
    expect(f.sentTo(LEAD).filter((text) => /refused the successor start of the executor role.*bb work-board staffing show/.test(text))).toHaveLength(1);

    const g = await started();
    detach(g);
    g.world.answer = (attemptId) => ({ attemptId, status: "unknown", message: "The host did not answer." }) as never;
    const text = (await ask(g)).text;
    expect(text).toMatch(/successor outcome is unknown/);
    const unknown = (await g.call("getStaffing", { taskId: g.task.id })).rounds[0]!.roles[0]!;
    expect(unknown.hold).toMatchObject({ code: "unknown", message: expect.stringMatching(/unknown outcome; a session may exist and attempt .* is reconciled by id/) });
    expect((await g.run(["staffing", "show", g.task.key])).stdout).toMatch(/held: unknown/);
  });
});

describe("successor refusals carry a code", () => {
  const code = (result: { text: string }) => /^\[([a-z_]+)\] /.exec(result.text)?.[1];
  /** The real tool answer, so the prefix is checked where an agent reads it. */
  const tool = async (f: Fixture, input: Record<string, unknown>, context: Record<string, unknown> = { threadId: LEAD }) => {
    const result = await f.harness.callAgentTool(STAFFING_TOOL, input, context as never) as string | { content: { text: string }[]; isError?: boolean };
    return typeof result === "string" ? { text: result, isError: false } : { text: result.content[0]!.text, isError: result.isError === true };
  };
  const secret = () => `ghp_${"A".repeat(36)}`;

  it("tells successor before the arguments are parsed, and leaves the other actions alone", async () => {
    const f = await started();
    detach(f);
    expect(await tool(f, { action: "successor", key: f.task.key, role: "executor" })).toMatchObject({ isError: true, text: expect.stringMatching(/^\[invalid_input\] Invalid input for successor: .*nothing was changed$/) });
    expect(await tool(f, { action: "successor", key: f.task.key, role: "executor", reason: REASON, expectedRevision: 1, previousAttemptId: "x", inputs: INPUTS }, {})).toMatchObject({ isError: true, text: "[missing_caller] No calling thread context; nothing was changed" });
    const other = await tool(f, { action: "retry", key: f.task.key });
    expect(other.isError).toBe(true);
    expect(other.text).toMatch(/^Invalid input for retry/);
    expect((await tool(f, { action: "retry", key: f.task.key }, {})).text).toBe("No calling thread context; nothing was changed");
    expect(f.attempts()).toHaveLength(1);
  });

  it("names every refusal of the service before anything is claimed, without echoing a rejected value", async () => {
    const f = await started();
    const live = await ask(f);
    expect(code(live)).toBe("previous_session_live");
    expect(live.refused).toBe(true);
    detach(f);
    const cases: [string, Record<string, unknown>, string?][] = [
      ["not_current_lead", {}, PLANNER],
      ["stale_revision", { expectedRevision: revision(f) + 1 }],
      ["stale_previous_attempt", { previousAttemptId: "attempt-not-the-last" }],
      ["invalid_selection", { profile: "light", providerId: "codex", modelId: "m", effort: "high" }],
      ["invalid_selection", { providerId: "codex" }],
      ["invalid_selection", { pair: { strength: "strong", effort: "high" } }],
      ["invalid_reason", { reason: `Handoff ${secret()}` }],
      ["invalid_inputs", { inputs: { task: `Use ${secret()}` } }],
      ["invalid_above_default_reason", { aboveDefaultReason: `Because ${secret()}` }],
    ];
    for (const [expected, extra, caller] of cases) {
      const result = await ask(f, extra, caller);
      expect(code(result), expected).toBe(expected);
      expect(result.refused).toBe(true);
      expect(result.text).not.toContain(secret());
    }
    f.plan("in_review");
    expect(code(await ask(f))).toBe("plan_not_approved");
    f.plan();
    f.attach("thr_other_executor", "executor", f.task.id, "working");
    expect(code(await ask(f))).toBe("role_filled");
    f.db.prepare("DELETE FROM task_threads WHERE thread_id='thr_other_executor'").run();
    expect(f.attempts()).toHaveLength(1);
    expect(f.events("successor_requested")).toHaveLength(0);

    const waiting = fixture();
    await waiting.ready();
    await waiting.ok(LEAD, { action: "declare", key: waiting.task.key, roles: [{ role: "executor", reason: "Work" }] });
    expect(code(await waiting.act(LEAD, { action: "successor", key: waiting.task.key, role: "executor", reason: REASON, expectedRevision: 1, previousAttemptId: "x", inputs: INPUTS }))).toBe("role_not_started");

    const g = await started();
    host(g, { thr_child: "error" });
    expect(code(await ask(g))).toBe("host_unknown");
  });

  it("names an open attempt of the role", async () => {
    const f = await started();
    detach(f);
    f.world.answer = (attemptId) => held(attemptId, "project_active_card_limit");
    await ask(f);
    expect(code(await ask(f))).toBe("successor_in_flight");
    f.db.prepare("DELETE FROM staffing_events WHERE kind='successor_requested'").run();
    expect(code(await ask(f))).toBe("launch_in_flight");
    const g = await started();
    detach(g);
    g.world.answer = (attemptId) => ({ attemptId, status: "unknown", message: "The host did not answer." }) as never;
    await ask(g);
    expect(code(await ask(g))).toBe("outcome_unknown");
  });

  it("starts the answer after admission with Spawn Gate's code or the local barrier's, keeping the result status", async () => {
    const f = await started();
    detach(f);
    f.world.answer = (attemptId) => refusal(attemptId, "profile_invalid");
    const refused = await tool(f, { action: "successor", key: f.task.key, role: "executor", reason: REASON, expectedRevision: revision(f), previousAttemptId: lastLaunch(f).attempt_id, inputs: INPUTS });
    expect(refused.isError).toBe(false);
    expect(refused.text).toMatch(/^\[profile_invalid\] executor: the successor start was refused before anything started .*call work_board_staffing successor again/);
    f.world.answer = (attemptId) => held(attemptId, "above_default_reason_required");
    expect(code(await ask(f))).toBe("above_default_reason_required");
    f.world.answer = (attemptId) => held(attemptId, "project_active_card_limit");
    const capped = await ask(f);
    expect(capped.text).toMatch(/^\[project_active_card_limit\] executor: the successor start is held .*do not call successor again/);

    const g = await started();
    detach(g);
    g.world.answer = (attemptId) => ({ attemptId, status: "unknown", message: "The host did not answer." }) as never;
    const unknown = await ask(g);
    expect(unknown.refused).toBe(false);
    expect(unknown.text).toMatch(/^\[outcome_unknown\] executor: the successor outcome is unknown\. A session may exist/);

    const h = await started();
    detach(h);
    h.world.gateInstalled = false;
    expect(code(await ask(h))).toBe("spawn_gate_unavailable");

    const v2 = await startedV2();
    detach(v2);
    v2.world.beforeV2Claim = () => v2.attach("thr_child", "executor");
    const superseded = await ask(v2);
    expect(code(superseded)).toBe("stale_claim");
    expect(launchCount(v2)).toBe(1);
  });

  it("does not present an unexpected failure as an expected refusal", async () => {
    const f = await started();
    detach(f);
    f.vi.spyOn(f.store.tasks, "getTaskByKey").mockImplementation(() => { throw new Error("storage went away"); });
    const result = await ask(f);
    f.vi.restoreAllMocks();
    expect(result.refused).toBe(true);
    expect(result.text).toMatch(/^Unexpected failure: storage went away\. The successor start may already have been requested/);
    expect(result.text).not.toMatch(/^\[|nothing was changed/);
  });
});
