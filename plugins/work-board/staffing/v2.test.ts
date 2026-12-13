import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exportProject, importProject, readProjectArchive } from "../archive";
import { ordinaryBytes, PLAN_TASK_MAX_BYTES, TASK_MAX_BYTES } from "../archive/paging";
import { cardOrdinaryBytes } from "../archive/card-size";
import { captureProject } from "../archive/storage";
import { archiveTaskSchema } from "../archive/contract";
import { normalizedArchiveTask } from "../archive/legacy-normalization";
import { afterEach, describe, expect, it } from "vitest";
import { createUlid } from "../db/store";
import { createDod } from "../dod/store";
import { createPlanStore } from "../plans/store";
import type { StaffingView } from "../shared/staffing";
import { captureStaffingProject, restoreStaffing, staffingRecordProblem } from "./archive";
import { fixture, fixtures, INPUTS, LEAD, MANAGER, PLANNER, rpcError } from "./fixture";

afterEach(async () => { await Promise.all(fixtures.splice(0).map(f => f.dispose())); });
const pair = { strength: "strong", effort: "high" };
type Fixture = ReturnType<typeof fixture>;
const declare = (f: Fixture) => f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Implementation" }] });
const activate = (f: Fixture) => f.harness.callRpc("activateStaffingV2", { projectId: f.project.id, archiveV39Ready: true });
const propose = (f: Fixture, caller: string, selection = pair) =>
  f.ok(caller, { action: "propose", key: f.task.key, role: "executor", pair: selection, reason: "Implementation", ...(caller === LEAD ? { inputs: INPUTS } : {}) });

function archiveFixture(f: Fixture) {
  const author = { kind: "person", name: "Owner", threadId: null } as const;
  const plans = createPlanStore(f.db, f.store.tasks);
  if (!plans.head(f.task.id)) plans.save({ taskId: f.task.id, op: "replace", baseVersion: 0, body: "# Plan", summary: "Fixture", author });
  f.harness.sdk.stub("files.read", async ({ path }) => {
    const bytes = await readFile(path);
    return { content: bytes.toString("base64"), contentEncoding: "base64", sizeBytes: bytes.length };
  });
  f.harness.sdk.stub("files.write", async ({ path, content, contentEncoding }) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, Buffer.from(content, contentEncoding));
    return { outcome: "written" };
  });
  f.harness.sdk.stub("files.mkdir", async ({ path }) => { await mkdir(path, { recursive: true }); return { ok: true }; });
  f.harness.sdk.stub("files.move", async ({ sourcePath, destinationPath }) => { await rename(sourcePath, destinationPath); return { ok: true }; });
  f.harness.sdk.stub("files.remove", async ({ path }) => { await rm(path, { recursive: true, force: true }); return { ok: true }; });
  f.harness.sdk.stub("files.listPaths", async ({ path }) => ({
    paths: (await readdir(path, { recursive: true, withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    })).map(item => ({ path: join(item.parentPath, item.name), name: item.name, kind: item.isDirectory() ? "directory" : "file" })),
    truncated: false,
  }));
}

async function readyV2() {
  const f = fixture();
  archiveFixture(f);
  await f.ready();
  f.world.v2 = true;
  f.world.profiles = [];
  await activate(f);
  return f;
}

describe("staffing v2", () => {
  it("does not activate with old profiles, mismatched echo, or unresolved v1 launches", async () => {
    const f = fixture();
    await f.ready();
    f.world.v2 = true;
    await expect(activate(f)).rejects.toThrow(/v1 catalog/);
    await f.agreeOn();
    f.world.answer = async () => { throw rpcError("transport_error", "lost reply"); };
    await f.sweep();
    f.world.profiles = [];
    await expect(activate(f)).rejects.toThrow(/pending v1/);
    f.world.catalogV2 = { ...f.world.catalogV2, projectId: "another" };
    await expect(activate(f)).rejects.toThrow(/unavailable/);
    expect(await f.call("getStaffingSetting", { projectId: f.project.id })).toMatchObject({ protocol: 1, enabled: true });
  });

  it("refuses cutover with waiting roles on a partially launched v1 round", async () => {
    const f = fixture();
    await f.ready();
    await f.agreeOn();
    await f.sweep();
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "qa", reason: "Verify" }] });
    f.world.v2 = true;
    f.world.profiles = [];
    await expect(activate(f)).rejects.toThrow(/partially launched v1 rounds/);
    const view: StaffingView = await f.call("getStaffing", { taskId: f.task.id });
    expect(view.rounds[0]).toMatchObject({ state: "open", roles: [{ state: "started" }, { state: "waiting" }] });
  });

  it("reminds a lead who joins after cutover, once and without a manager fallback", async () => {
    const f = fixture();
    await f.ready();
    await declare(f);
    f.db.prepare("DELETE FROM task_threads WHERE task_id=? AND role='lead'").run(f.task.id);
    f.world.v2 = true;
    f.world.profiles = [];
    await activate(f);
    await f.sweep();
    expect(f.threads.requests.filter((request) => /previous profile/.test(request.text))).toEqual([]);
    f.attach(LEAD, "lead");
    await f.sweep();
    await f.sweep();
    expect(f.sentTo(LEAD).filter((text) => text.includes("previous profile"))).toHaveLength(1);
    expect(f.sentTo(MANAGER).filter(text => text.includes("previous profile"))).toHaveLength(0);
  });

  it("retires an unlaunched v1 round and agrees only on an exact pair", async () => {
    const f = fixture();
    await f.ready();
    await declare(f);
    const before: StaffingView = await f.call("getStaffing", { taskId: f.task.id });
    f.world.v2 = true;
    f.world.profiles = [];
    await activate(f);
    await declare(f);
    await propose(f, LEAD);
    await propose(f, PLANNER, { ...pair, effort: "medium" });
    await f.sweep();
    expect(f.world.calls).toEqual([]);
    const view: StaffingView = await f.call("getStaffing", { taskId: f.task.id });
    expect(view.rounds.map(round => round.state)).toEqual(["open", "superseded"]);
    expect(view.rounds[1]!.revision).toBe(before.rounds[0]!.revision + 1);
    expect(view.rounds[1]!.events.at(-1)).toMatchObject({ kind: "superseded", data: { cause: "protocol_switch" } });
    const role = view.rounds[0]!.roles[0]!;
    expect(role.effective).toBeNull();
    expect(role.plannerProposal?.pair).toEqual({ ...pair, effort: "medium" });
    await f.ok(LEAD, { action: "decide", key: f.task.key, role: "executor", choose: "lead", expectedRevision: role.revision, reason: "Keep higher effort" });
    await f.sweep();
    expect(f.world.calls).toEqual([{ method: "staffing.start.v2", attemptId: f.attempts()[0].attempt_id }]);
    expect((await f.call("getStaffing", { taskId: f.task.id })).rounds[0]!.roles[0]!.launch).toMatchObject({
      providerId: "codex", modelId: "model-a", effort: "high", placement: { hostId: "host_fixture", familyKey: "strong-family" },
    });

    const history = captureStaffingProject(f.db, f.project.id).get(f.task.id)!;
    expect(staffingRecordProblem(history)).toBeUndefined();
    expect(JSON.stringify(history)).not.toMatch(/Fixture verified choice|expected_digest|claimDigest/);
    const target = fixture();
    expect(restoreStaffing(target.db, target.task.id, history)).toBe(true);
    await target.sweep();
    expect(target.world.calls).toEqual([]);
    expect(target.attempts()).toEqual([]);
    expect((await target.call("getStaffingSetting", { projectId: target.project.id })).enabled).toBe(false);
  });

  it("keeps a lost reply fenced until exact bound no-start evidence arrives", async () => {
    const f = await readyV2();
    f.world.v2Answer = async () => { throw rpcError("transport_error", "lost reply"); };
    await declare(f);
    await propose(f, LEAD);
    await propose(f, PLANNER);
    await f.sweep();
    const [attempt] = f.attempts();
    expect(attempt.state).toBe("unknown");
    const refusal = { attemptId: attempt.attempt_id, status: "refused", reasonCode: "stale_claim", message: "No start" } as const;
    f.world.v2Outcomes.set(attempt.attempt_id, { ...refusal, claimDigest: null });
    await f.sweep();
    expect(f.attempts()[0].state).toBe("unknown");
    expect(f.world.calls).toHaveLength(1);
    f.world.v2Outcomes.set(attempt.attempt_id, { ...refusal, claimDigest: f.bindings()[0]!.expected_digest });
    await f.sweep();
    expect(f.attempts()[0].state).toBe("refused");
    expect(f.world.calls).toHaveLength(1);
  });

  it("settles a bound no-start when Work Board's claim becomes held during dispatch", async () => {
    const f = await readyV2();
    f.world.beforeV2Claim = () => f.plan("in_review");
    await declare(f);
    await propose(f, LEAD);
    await propose(f, PLANNER);
    await f.sweep();
    const [attempt] = f.attempts();
    expect(attempt.state).toBe("refused");
    expect(f.world.v2Outcomes.get(attempt.attempt_id)).toMatchObject({
      claimDigest: f.bindings()[0]!.expected_digest, status: "refused", reasonCode: "stale_claim",
    });
    expect(f.world.calls).toHaveLength(1);
    expect(f.service.view(f.task.id).rounds.flatMap((round) => round.roles).flatMap((role) => role.launch ? [role.launch] : [])).toEqual([]);
  });

  it("keeps a catalog hold on the same ID until the revision changes", async () => {
    const f = await readyV2();
    f.world.v2Answer = (attemptId, claimDigest) => ({
      attemptId, claimDigest, status: "held", reasonCode: "no_eligible_selection", message: "No eligible model",
    });
    await declare(f);
    await propose(f, LEAD);
    await propose(f, PLANNER);
    await f.sweep();
    const [attempt] = f.attempts();
    expect(attempt.state).toBe("cap_held");
    f.db.prepare("UPDATE staffing_attempts SET updated_at='2000-01-01T00:00:00.000Z'").run();
    await f.sweep();
    expect(f.world.calls).toHaveLength(1);
    f.world.catalogV2.revision = "v2-r2";
    f.world.v2Answer = undefined;
    await f.sweep();
    expect(f.world.calls).toEqual([
      { attemptId: attempt.attempt_id, method: "staffing.start.v2" },
      { attemptId: attempt.attempt_id, method: "staffing.start.v2" },
    ]);
    expect(f.attempts()[0].state).toBe("started");
  });

  it.each(["pair", "explicit"])("binds a permissions-checked emergency %s without changing protocols", async kind => {
    const f = await readyV2();
    await declare(f);
    f.world.catalogV2 = { ...f.world.catalogV2, state: "empty", choices: [] };
    const selected = kind === "pair" ? { pair } : { providerId: "codex", modelId: "model-a", effort: "high" };
    const request = { ...selected, action: "emergency", key: f.task.key, role: "executor", reason: "Catalog unusable for the automatic start", inputs: INPUTS };
    expect((await f.act(PLANNER, request)).refused).toBe(true);
    await f.ok(LEAD, request);
    expect(f.world.calls).toEqual([{ attemptId: f.attempts()[0].attempt_id, method: "staffing.emergency.start.v2" }]);
    const staffing = captureStaffingProject(f.db, f.project.id).get(f.task.id)!;
    expect(staffingRecordProblem(staffing)).toBeUndefined();
    expect(staffing.events.find(event => event.kind === "emergency_requested")?.data).toMatchObject({ selection: { kind } });
    expect(staffing.launches[0]?.placement?.familyKey ?? null).toBe(kind === "explicit" ? null : "strong-family");
  });

  it("writes v39 only with the flag and adds no archive paths", async () => {
    const f = fixture();
    archiveFixture(f);
    await f.ready();
    await declare(f);
    const root = await mkdtemp(join(tmpdir(), "staffing-archive-"));
    try {
      for (const { id } of f.store.tasks.listTaskThreads(f.task.id)) {
        f.db.prepare("UPDATE task_threads SET id=? WHERE id=?").run(createUlid(), id);
      }
      f.db.prepare("UPDATE task_plans SET first_approved_version=approved_version WHERE task_id=?").run(f.task.id);
      const legacy = join(root, "legacy"), flaggedLegacy = join(root, "flagged-legacy"), current = join(root, "current");
      await exportProject(f.bb, f.store, f.project.id, legacy);
      await exportProject(f.bb, f.store, f.project.id, flaggedLegacy, undefined, { staffingV2: true });
      const taskPath = `tasks/${f.task.id}.json`;
      for (const path of ["project.json", taskPath]) {
        expect(await readFile(join(flaggedLegacy, path))).toEqual(await readFile(join(legacy, path)));
      }
      f.world.v2 = true;
      f.world.profiles = [];
      await activate(f);
      await declare(f);
      await propose(f, LEAD);
      await propose(f, PLANNER);
      await f.sweep();
      await expect(exportProject(f.bb, f.store, f.project.id, current)).rejects.toThrow(/--staffing-v2/);
      await exportProject(f.bb, f.store, f.project.id, current, undefined, { staffingV2: true });
      expect((await readdir(current, { recursive: true })).sort()).toEqual((await readdir(legacy, { recursive: true })).sort());
      const archive = await readProjectArchive(f.bb, undefined, current);
      expect(archive.manifest.version).toBe(39);
      const target = fixture();
      archiveFixture(target);
      target.db.prepare("UPDATE projects SET prefix='OTHER'").run();
      await importProject(target.bb, target.store, current, false);
      expect(target.attempts()).toHaveLength(0);
      expect(target.world.calls).toHaveLength(0);
      expect(await target.call("getStaffingSetting", { projectId: f.project.id })).toMatchObject({ enabled: false, protocol: 1 });
      f.db.prepare("UPDATE task_plans SET body=? WHERE task_id=?").run("t".repeat(PLAN_TASK_MAX_BYTES), f.task.id);
      f.db.prepare("UPDATE task_plan_versions SET body=? WHERE task_id=?").run("t".repeat(PLAN_TASK_MAX_BYTES), f.task.id);
      await expect(exportProject(f.bb, f.store, f.project.id, current, undefined, { staffingV2: true })).rejects.toThrow(/exceeds the task size limit/);
      expect((await readProjectArchive(f.bb, undefined, current)).manifest.version).toBe(39);
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("rejects v39 ordinary task data above 1 MiB without publishing a partial snapshot", async () => {
    const f = await readyV2();
    await declare(f);
    for (const { id } of f.store.tasks.listTaskThreads(f.task.id)) {
      f.db.prepare("UPDATE task_threads SET id=? WHERE id=?").run(createUlid(), id);
    }
    f.db.prepare("UPDATE task_plans SET first_approved_version=approved_version WHERE task_id=?").run(f.task.id);
    const root = await mkdtemp(join(tmpdir(), "staffing-size-"));
    try {
      f.store.tasks.createComment({ taskId: f.task.id, kind: "system", body: "Fixture comment", authorName: "Work Board" });
      f.db.prepare("UPDATE comments SET body=? WHERE task_id=?").run("t".repeat(TASK_MAX_BYTES), f.task.id);
      await expect(exportProject(f.bb, f.store, f.project.id, join(root, "out"), undefined, { staffingV2: true })).rejects.toThrow(/exceeds the task size limit/);
      expect(await readdir(root)).toEqual([]);
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("round trips a v43 staffing record at the ordinary limit when a legacy link expands", async () => {
    const f = await readyV2();
    await declare(f);
    for (const { id } of f.store.tasks.listTaskThreads(f.task.id)) f.db.prepare("UPDATE task_threads SET id=? WHERE id=?").run(createUlid(), id);
    f.db.prepare("UPDATE task_plans SET first_approved_version=approved_version WHERE task_id=?").run(f.task.id);
    f.db.transaction(() => createDod(f.db, f.store.tasks, f.task.id, ["First"], true, "You"))();
    f.store.tasks.createComment({ taskId: f.task.id, kind: "user", body: "Link /api/v1/plugins/tasks/example", authorName: "Owner" });
    const snapshot = captureProject(f.bb, f.store, f.project.id).records.find(record => record.task.id === f.task.id)!;
    const projected = archiveTaskSchema.parse({ ...snapshot, attachments: snapshot.attachments.map(({ blobPath: _path, ...attachment }) => ({ ...attachment, sha256: "0".repeat(64) })) });
    const padding = TASK_MAX_BYTES - ordinaryBytes(normalizedArchiveTask(projected));
    expect(padding).toBeGreaterThan(0);
    f.db.prepare("UPDATE tasks SET description=? WHERE id=?").run("x".repeat(padding), f.task.id);
    const root = await mkdtemp(join(tmpdir(), "staffing-link-"));
    try {
      await exportProject(f.bb, f.store, f.project.id, root, undefined, { staffingV2: true });
      const read = await readProjectArchive(f.bb, undefined, root);
      expect(read.manifest.version).toBe(43);
      const target = fixture();
      archiveFixture(target);
      target.db.prepare("UPDATE projects SET prefix='OTHER'").run();
      await importProject(target.bb, target.store, root, false);
      expect(target.db.prepare("SELECT COUNT(*) AS n FROM task_dod WHERE task_id=?").get(f.task.id)).toEqual({ n: 1 });
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("applies staffing v2 size rules to v43 and accepts its paged form", async () => {
    const f = await readyV2();
    await declare(f);
    for (const { id } of f.store.tasks.listTaskThreads(f.task.id)) f.db.prepare("UPDATE task_threads SET id=? WHERE id=?").run(createUlid(), id);
    f.db.prepare("UPDATE task_plans SET first_approved_version=approved_version WHERE task_id=?").run(f.task.id);
    f.db.transaction(() => createDod(f.db, f.store.tasks, f.task.id, ["First"], true, "You"))();
    const snapshot = captureProject(f.bb, f.store, f.project.id).records.find(record => record.task.id === f.task.id)!;
    const projected = archiveTaskSchema.parse({ ...snapshot, attachments: snapshot.attachments.map(({ blobPath: _path, ...attachment }) => ({ ...attachment, sha256: "0".repeat(64) })) });
    expect(cardOrdinaryBytes(f.bb, f.store, f.task.id)).toBe(ordinaryBytes(projected));
    f.store.tasks.createComment({ taskId: f.task.id, kind: "user", body: "x".repeat(TASK_MAX_BYTES), authorName: "Owner" });
    const root = await mkdtemp(join(tmpdir(), "staffing-v43-"));
    try {
      await expect(exportProject(f.bb, f.store, f.project.id, join(root, "ordinary"), undefined, { staffingV2: true })).rejects.toThrow(/exceeds the task size limit/);
      const paged = join(root, "paged");
      await exportProject(f.bb, f.store, f.project.id, paged, undefined, { staffingV2: true, pageLargeTaskRecords: true });
      const manifest = JSON.parse(await readFile(join(paged, "project.json"), "utf8"));
      expect(manifest).toMatchObject({ version: 40, recordVersion: 43 });
      expect((await readProjectArchive(f.bb, undefined, paged)).records.find(record => record.task.id === f.task.id)?.definitionOfDone?.items).toHaveLength(1);
      const target = fixture();
      archiveFixture(target);
      target.db.prepare("UPDATE projects SET prefix='OTHER'").run();
      await importProject(target.bb, target.store, paged, false);
      expect(target.db.prepare("SELECT COUNT(*) AS n FROM task_dod WHERE task_id=?").get(f.task.id)).toEqual({ n: 1 });
      const pointer = JSON.parse(await readFile(join(paged, "tasks", `${f.task.id}.json`), "utf8"));
      const parts = await Promise.all(Array.from({ length: pointer.partCount }, (_, index) => readFile(join(paged, "task-pages", f.task.id, `${index + 1}.part`))));
      await writeFile(join(paged, "tasks", `${f.task.id}.json`), Buffer.concat(parts));
      delete manifest.recordVersion;
      manifest.version = 43;
      await writeFile(join(paged, "project.json"), JSON.stringify(manifest));
      await expect(readProjectArchive(f.bb, undefined, paged)).rejects.toThrow(/exceeds its size limit/);
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("shows confirmed empty status, with one notice per episode and no disable", async () => {
    const f = await readyV2();
    const ready = f.world.catalogV2;
    f.world.catalogV2 = { ...ready, state: "empty", choices: [] };
    await f.sweep();
    await f.sweep();
    expect(await f.call("getStaffingSetting", { projectId: f.project.id })).toMatchObject({ enabled: true, readiness: "empty" });
    expect(f.sentTo(MANAGER).filter(text => text.includes("catalog"))).toHaveLength(1);
    f.world.catalogV2 = { ...ready, state: "unavailable", choices: [] };
    await f.sweep();
    f.world.catalogV2 = { ...ready, state: "empty", choices: [] };
    await f.sweep();
    expect(f.sentTo(MANAGER).filter((text) => text.includes("catalog"))).toHaveLength(1);
    f.world.catalogV2 = ready;
    await f.sweep();
    f.world.catalogV2 = { ...ready, state: "empty", choices: [] };
    await f.sweep();
    expect(f.sentTo(MANAGER).filter(text => text.includes("catalog"))).toHaveLength(2);
    await f.call("updateStaffingSetting", { projectId: f.project.id, enabled: false });
    await expect(f.enable()).rejects.toThrow(/catalog is empty/);
  });
});

describe.each([1, 2] as const)("fast-path project archive v%i", protocol => {
  it("exports and imports the new emergency reason", async () => {
    const f = fixture(); archiveFixture(f); await f.ready();
    if (protocol === 2) { f.world.v2 = true; f.world.profiles = []; await activate(f); }
    await declare(f);
    f.db.prepare("DELETE FROM task_plans WHERE task_id=?").run(f.task.id);
    f.db.prepare("UPDATE projects SET plan_exemption_policy='manager' WHERE id=?").run(f.project.id);
    f.db.prepare("INSERT INTO task_plan_exemptions(task_id,reason,by_thread_id,at) VALUES (?,?,?,?)").run(f.task.id, "Small change", LEAD, new Date().toISOString());
    await f.ok(LEAD, { action: "emergency", key: f.task.key, role: "executor", reason: "Explicit start", inputs: INPUTS, ...(protocol === 1 ? { profile: "standard" } : { pair }) });
    for (const { id } of f.store.tasks.listTaskThreads(f.task.id)) f.db.prepare("UPDATE task_threads SET id=? WHERE id=?").run(createUlid(), id);
    const root = await mkdtemp(join(tmpdir(), "staffing-fast-path-"));
    try {
      await exportProject(f.bb, f.store, f.project.id, root, undefined, { staffingV2: protocol === 2 });
      const archive = await readProjectArchive(f.bb, undefined, root);
      expect(archive.manifest.version).toBe(protocol === 1 ? 38 : 39);
      expect(archive.records.find(r => r.task.id === f.task.id)!.staffing!.events.find(e => e.kind === "emergency_requested")!.data).toMatchObject({ previous: "fast_path" });
      const target = fixture(); archiveFixture(target);
      target.db.prepare("UPDATE projects SET prefix='OTHER'").run();
      await importProject(target.bb, target.store, root, false);
      const events = target.db.prepare<[], { data: string }>("SELECT data FROM staffing_events WHERE kind='emergency_requested'").all();
      expect(events.some(e => JSON.parse(e.data).previous === "fast_path")).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
