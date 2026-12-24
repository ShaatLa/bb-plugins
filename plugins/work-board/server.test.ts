import { legacyBoard } from "./db/legacy-schedule-fixture";
import { navigationBadgeCounts } from "./api/badge";
import { attachNamedTaskThread } from "./lifecycle/discovery";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import plugin, { WORK_BOARD_PLUGIN_VERSION } from "./server";
import pkg from "./package.json" with { type: "json" };
import { createStore } from "./api";
import { BB_PROJECT, MANAGER, resetAuto, restoreAuto } from "./queue/auto-fixture";
import { setAutoDispatch } from "./queue/auto-settings";
import { queueAdd } from "./queue/store";

describe("Tasks plugin scaffold", () => {
  it("migrates legacy settings once without replacing project overrides", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board", settings: {
      autoArchiveAfterDays: "14", defaultScreen: "active",
    } });
    try {
      const store = createStore(bb);
      const legacy = store.tasks.createProject({ name: "Legacy", prefix: "OLD", color: "blue" });
      const explicit = store.tasks.createProject({ name: "Explicit", prefix: "EXP", color: "red" });
      bb.storage.database().prepare("UPDATE projects SET auto_archive_after_days = NULL WHERE id = ?").run(legacy.id);
      // Saved preferences may still carry the removed notification mode, which the strict schema refuses.
      await bb.storage.kv.set("board:preferences", { defaultScreen: "active", statusNotifications: "all" });
      await plugin(bb);
      expect(await bb.storage.kv.get("board:preferences")).toEqual({ defaultScreen: "active" });
      expect(store.tasks.getProject(legacy.id)).toMatchObject({ autoArchiveAfterDays: "14" });
      expect(store.tasks.getProject(explicit.id)).toMatchObject({ autoArchiveAfterDays: "off" });
      expect(await harness.callRpc("getBoardPreferences", null)).toEqual({ defaultScreen: "active" });
      await harness.callRpc("updateProject", { projectId: legacy.id, autoArchiveAfterDays: "off" });
      const replacement = await harness.lifecycle.reload(plugin);
      try {
        // Only the native global settings stay; the legacy migration fields are gone.
        expect(replacement.harness.registrations.schedules.map(entry => entry.name)).not.toContain("checks");
        expect(replacement.harness.registrations.services.map(entry => entry.name)).not.toContain("checks-due");
        expect(replacement.harness.registrations.rpcMethods).not.toContain("getChecksStatus");
        expect(replacement.harness.registrations.agentTools.map(entry => entry.name)).not.toContain("work_board_pr_contributor_add");
        expect(Object.keys(replacement.harness.registrations.settingsDescriptors ?? {})).toEqual(["startScreen", "openThreadsIn", "badgeOpen", "badgeWaitingOnOwner", "badgeInReview", "badgeNeedsAnswer", "badgeFailedThread"]);
        const projects = await replacement.harness.callRpc("listProjects", {});
        expect(projects).toMatchObject({ projects: expect.arrayContaining([
          expect.objectContaining({ id: legacy.id, autoArchiveAfterDays: "off" }),
        ]) });
        const created = await replacement.harness.callRpc("createProject", { name: "New", prefix: "NEW", color: "blue" });
        expect(created).toMatchObject({ project: { autoArchiveAfterDays: "off" } });
        await expect(replacement.harness.callRpc("updateProject", { projectId: legacy.id, autoArchiveAfterDays: "1" })).rejects.toThrow();
      } finally {
        await replacement.harness.dispose();
      }
    } finally {
      await harness.dispose();
    }
  });

  it("counts and discovers upgraded result cards, and sends no notice for a stored notification mode", async () => {
    const send = vi.fn(async (_input: unknown) => ({ ok: true, channels: ["desktop"] }));
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { plugins: { callRpc: send } } });
    try {
      const f = legacyBoard(bb.storage.database());
      const store = createStore(bb);
      expect(navigationBadgeCounts(bb, ["open"]).count).toBe(3);
      const thread = makeThreadResponse({ id: "thr_discovered", title: "Review EXA-2", projectId: "proj_example", status: "active" });
      attachNamedTaskThread(bb, store, thread);
      expect(store.tasks.listTaskThreads(f.pending).map(link => link.threadId)).toContain(thread.id);
      store.tasks.updateTask(f.pending, { status: "in_progress" });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(send).not.toHaveBeenCalled();
    } finally { await harness.dispose(); }
  });

  it("cancels a pending timed start on a card with no lead before the first dispatcher pass, and notes it once across two starts", async () => {
    // The launch spy: Spawn Gate's builder, the only way the automatic dispatcher starts a card that has no lead.
    const launched: string[] = [];
    const callRpc = vi.fn(async ({ method, input, outputSchema }: { method: string; input: { args?: string[]; dryRun?: boolean }; outputSchema: { parse: (value: unknown) => unknown } }) => {
      if (method === "config.get") return outputSchema.parse({ enabled: true, method: "script" });
      if (method === "activeCards.capabilities.v1") return outputSchema.parse({ protocol: 1, cardStarts: "required" });
      if (input.dryRun) return outputSchema.parse({ dryRun: true });
      launched.push(input.args![input.args!.indexOf("--card") + 1]!);
      const result = { dryRun: false, threadId: "thr_launched" };
      return outputSchema.parse(method === "start.v2" ? { outcome: "success", result } : result);
    });
    resetAuto();
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: {
      plugins: { list: async () => ({ plugins: [{ id: "spawn-gate", enabled: true }] }), callRpc },
      threads: {
        get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: BB_PROJECT, parentThreadId: null, status: "idle" }),
        list: async () => [],
        queue: { list: async () => [] },
      },
      hosts: { list: async () => [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }] },
      system: { config: async () => ({ primaryHostId: "host_a" }) },
    } as never });
    try {
      const store = createStore(bb);
      const tracker = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue", linkedBbProjectId: BB_PROJECT });
      const scheduled = store.tasks.createTask({ projectId: tracker.id, title: "Night job", status: "todo" });
      const next = store.tasks.createTask({ projectId: tracker.id, title: "Next job", status: "todo" });
      const db = bb.storage.database();
      const at = new Date().toISOString();
      db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, ?, ?, NULL)").run(tracker.id, MANAGER, at);
      // No project limit: the pass needs no occupancy proof from the host.
      db.prepare("INSERT INTO project_active_card_limits(project_id,card_limit,revision,updated_at) VALUES (?,NULL,1,?)").run(tracker.id, at);
      setAutoDispatch(db, tracker.id, true);
      for (const task of [scheduled, next]) queueAdd(db, { taskId: task.id, start: true, actor: MANAGER });
      db.prepare("INSERT INTO scheduled_starts(id,task_id,project_id,start_at,mode,builder_args,setter,state,parent_thread_id,created_at,updated_at) VALUES ('s1',?,?,'2000-01-01T00:00:00.000Z','spawn_gate','[]','owner','scheduled',?,?,?)").run(scheduled.id, tracker.id, MANAGER, at, at);

      await plugin(bb);
      // The card behind the cancelled head is launched, so the pass did run and could launch.
      await vi.waitFor(() => expect(launched).toEqual(["EXA-2"]));
      const upgraded = await harness.lifecycle.reload(plugin);
      try {
        await upgraded.harness.behavior.runSchedule("start-queue");
        const reopened = upgraded.bb.storage.database();
        expect(reopened.prepare("SELECT state FROM scheduled_starts WHERE id='s1'").all()).toEqual([{ state: "canceled" }]);
        expect(reopened.prepare("SELECT count(*) AS n FROM task_queue WHERE task_id=?").get(scheduled.id)).toEqual({ n: 0 });
        const notes = createStore(upgraded.bb).tasks.listComments(scheduled.id).map((comment) => comment.body);
        expect(notes.filter((body) => /^Scheduled start of .+ cancelled: .+ Nothing was launched\. Removed from the queue/.test(body))).toHaveLength(1);
        expect(launched).not.toContain("EXA-1");
      } finally { await upgraded.harness.dispose(); }
    } finally {
      restoreAuto();
      await harness.dispose();
    }
  });

  it("reports the version of the package manifest", () => {
    expect(WORK_BOARD_PLUGIN_VERSION).toBe(pkg.version);
    expect(WORK_BOARD_PLUGIN_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("registers the CLI and RPC surfaces after opening plugin storage", async () => {
    const queued = vi.fn(async () => []);
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { threads: { queue: { list: queued } } } });

    await plugin(bb);
    expect(queued).not.toHaveBeenCalled();
    await harness.behavior.runService("recover-retry-waits").done;
    expect(queued).toHaveBeenCalledWith(expect.objectContaining({ waitHolder: "plugin:work-board" }));

    const { schedules, cli, rpcMethods } = harness.registrations;
    expect(harness.registrations.agentTools.map(tool => tool.name)).not.toContain("work_board_staffing");
    expect(schedules.map(job => job.name)).not.toContain("staffing");
    expect(cli!.commands.map(cmd => cmd.name)).not.toContain("staffing");
    expect(rpcMethods).not.toEqual(expect.arrayContaining(["getStaffing"]));
    for (const name of ["getStaffing", "getStaffingSetting", "updateStaffingSetting", "activateStaffingV2", "staffing.claim.get.v1", "staffing.claim.get.v2", "staffing.capabilities.v2"]) expect(rpcMethods).not.toContain(name);
    expect(rpcMethods).toEqual(expect.arrayContaining(["activeCards.settle.v1", "taskThreadsAttach", "listProjects", "config.get"]));

    expect(schedules.map(job => job.name).sort()).toEqual(["active-card-auto-limit", "active-card-limits", "archive-finished-reviews", "attention-reconcile", "auto-archive-tasks", "capacity-waits", "git-pr-sync", "held-check-answers", "lead-idle", "manager-claim-notices", "manager-rotation", "pause-samples", "pause-signals", "plan-debt", "plan-iteration-notices", "plan-reduction-notices", "queue-scan", "scheduled-starts", "start-queue", "storage-maintenance", "working-not-started"]);
    // Recurring cards and timed card starts moved to bb automations: no schedule command is listed, and the removed RPC names stay only to answer with that.
    expect(cli!.commands.filter(cmd => /^schedule(?: |$)/.test(cmd.name))).toEqual([]);
    expect(rpcMethods.filter(method => /schedule/i.test(method)).sort()).toEqual(["cancelScheduledStart", "changeScheduledStart", "checkScheduledStart", "getScheduledStart", "listScheduledStartLog", "resolveScheduledStart", "scheduleOptions", "scheduleStart"]);
    expect(harness.logEntries).toEqual([
      {
        level: "info",
        message: `Work Board ${WORK_BOARD_PLUGIN_VERSION} loaded`,
      },
    ]);
    await expect(harness.callRpc("ping", null)).resolves.toEqual({
      ok: true,
      version: WORK_BOARD_PLUGIN_VERSION,
    });
    await expect(harness.runCli(["status"])).resolves.toEqual({
      exitCode: 0,
      stdout: `Work Board ${WORK_BOARD_PLUGIN_VERSION}`,
      stderr: "",
    });
    await expect(harness.runCli(["status", "--json"])).resolves.toEqual({
      exitCode: 0,
      stdout: JSON.stringify({
        name: "Work Board",
        version: WORK_BOARD_PLUGIN_VERSION,
      }),
      stderr: "",
    });

    await harness.dispose();
  });
});

describe("task link instructions", () => {
  it("are contributed only to threads in bb projects linked to Work Board", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Linked", "--prefix", "LNK", "--bb-project", "proj_linked"]);

    const provider = harness.registrations.instructionProvider!;
    expect(provider({ threadId: "thr_a", projectId: "proj_linked" })).toContain(
      "[EXA-12](/plugins/work-board/work-board/task/EXA-12)",
    );
    expect(provider({ threadId: "thr_b", projectId: "proj_other" })).toBeNull();
    const shown = JSON.parse((await harness.runCli(["create", "--project", "LNK", "--title", "One", "--json"])).stdout);
    expect(shown.link).toBe(`[${shown.task.key}](/plugins/work-board/work-board/task/${shown.task.key})`);
    await harness.dispose();
  });
});
