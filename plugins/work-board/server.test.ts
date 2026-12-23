import { legacyBoard } from "./db/legacy-schedule-fixture";
import { navigationBadgeCounts } from "./api/badge";
import { attachNamedTaskThread } from "./lifecycle/discovery";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import plugin, { WORK_BOARD_PLUGIN_VERSION } from "./server";
import pkg from "./package.json" with { type: "json" };
import { createStore } from "./api";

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

    expect(schedules.map(job => job.name).sort()).toEqual(["active-card-limits", "attention-reconcile", "auto-archive-tasks", "capacity-waits", "git-pr-sync", "held-check-answers", "lead-idle", "manager-claim-notices", "pause-samples", "pause-signals", "plan-debt", "plan-iteration-notices", "plan-reduction-notices", "queue-scan", "scheduled-starts", "start-queue", "storage-maintenance", "working-not-started"]);
    // Recurring cards moved to Automations; the only schedule surface is a card's scheduled start (schedule/).
    expect(cli!.commands.filter(cmd => /^schedule(?: |$)/.test(cmd.name)).map(cmd => cmd.name).sort()).toEqual(["schedule"]);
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
