import { getWorkflowPolicy } from "../shared/workflow-policy";
import { DEFAULT_TASK_STATUSES } from "../shared/statuses.js";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { createStore } from "../api";
import type { Comment, Project, Task } from "../db";
import { delegationRpcContract } from "./contract";
import { buildSeedPrompt, registerDelegation } from ".";
import { writeLimit } from "../active-limit/store";

function createTestPreset(
  store: ReturnType<typeof createStore>,
  overrides: Partial<{
    environmentKind: "project-default" | "new-worktree";
    baseBranch: string | null;
    machineId: string | null;
  }> = {},
) {
  return store.tasks.createPreset({
    name: "Test worker",
    providerId: "claude-code",
    modelId: "claude-sonnet-5",
    reasoningLevel: "high",
    serviceTier: "fast",
    permissionMode: "full",
    environmentKind: overrides.environmentKind ?? "project-default",
    baseBranch: overrides.baseBranch ?? null,
    machineId: overrides.machineId ?? null,
    instructions: "",
    builtin: false,
  });
}

describe("task delegation", () => {
  it("keeps a successful spawn when the workflow makes its move a blocked completion", async () => {
    let changeWorkflow = () => {};
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { threads: {
      spawn: async () => { changeWorkflow(); return { id: "thr_delegated" }; },
      get: async () => makeThreadResponse({ id: "thr_delegated", status: "starting" }),
    } } });
    try {
      const store = createStore(bb);
      const project = store.tasks.createProject({ name: "Project", prefix: "EXA", color: "blue", linkedBbProjectId: "proj_bb" });
      store.tasks.updateProject(project.id, { dodEnabled: "on" });
      writeLimit(bb.storage.database(), project.id, 3, 0);
      harness.sdk.stub("threads.list", async () => []);
      const task = store.tasks.createTask({ projectId: project.id, title: "Task", status: "todo", dodItems: ["finish"] });
      changeWorkflow = () => { store.tasks.updateProject(project.id, { workflowPolicy: { ...getWorkflowPolicy(project), closedStatuses: ["in_progress", "done", "canceled"] } }); };
      registerDelegation(bb, store);
      const preset = createTestPreset(store);
      await harness.callRpc("delegate", { taskId: task.id, presetId: preset.id });
      expect(store.tasks.getTask(task.id)?.status).toBe("todo");
      expect(store.tasks.listTaskThreads(task.id)).toHaveLength(1);
      expect(store.tasks.listComments(task.id).some(comment => comment.body.includes("Automatic status move skipped") && comment.body.includes("finish"))).toBe(true);
      expect(bb.storage.database().prepare("SELECT state,thread_id FROM active_card_reservations WHERE task_id=?").all(task.id)).toEqual([{ state: "attached", thread_id: "thr_delegated" }]);
      expect(bb.storage.database().prepare("SELECT * FROM task_closures WHERE task_id=?").all(task.id)).toHaveLength(0);
      expect(harness.realtimeSignals.map(signal => signal.channel)).toEqual(expect.arrayContaining(["threads:changed", "tasks:changed", "comments:changed"]));
      expect(JSON.stringify(harness.sdk.callsTo("threads.send"))).toContain("Automatic status move skipped");
    } finally { await harness.dispose(); }
  });
  it("spawns from a preset, attaches the thread, advances status, comments, and invalidates", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: {
        threads: {
          spawn: async () => ({ id: "thr_delegated" }),
          get: async () =>
            makeThreadResponse({ id: "thr_delegated", status: "starting" }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Tasks plugin",
      prefix: "TASK",
      color: "blue",
      linkedBbProjectId: "proj_bb",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Implement delegation",
      description: "Build the core agent loop.",
      status: "todo",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store);

    const result = delegationRpcContract.delegate.output.parse(
      await harness.callRpc("delegate", {
        taskId: task.id,
        presetId: preset.id,
        extraInstructions: "Run the focused tests before reporting back.",
      }),
    );

    expect(result).toEqual({ threadId: "thr_delegated" });
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([
      [
        expect.objectContaining({
          projectId: "proj_bb",
          environment: { type: "project-default" },
          providerId: "claude-code",
          model: "claude-sonnet-5",
          reasoningLevel: "high",
          serviceTier: "fast",
          permissionMode: "full",
          title: "TASK-1 · Implement delegation",
          prompt: expect.stringContaining(
            "Run the focused tests before reporting back.",
          ),
          origin: "plugin",
          originPluginId: "work-board",
        }),
      ],
    ]);
    expect(store.tasks.listTaskThreads(task.id)).toEqual([
      expect.objectContaining({
        taskId: task.id,
        threadId: "thr_delegated",
        presetName: "Test worker",
        title: "TASK-1 · Implement delegation",
        liveStatus: "starting",
      }),
    ]);
    expect(store.tasks.getTask(task.id)?.status).toBe("in_progress");
    expect(store.tasks.listComments(task.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "system",
          authorName: "Work Board",
          body: "Status changed to In Progress by Work Board (dispatched to Test worker)",
        }),
        expect.objectContaining({
          kind: "system",
          authorName: "Work Board",
          presetName: "Test worker",
          threadId: "thr_delegated",
          body: "Dispatched to Test worker",
        }),
      ]),
    );
    expect(harness.realtimeSignals).toEqual([
      { channel: "threads:changed", payload: { taskId: task.id } },
      {
        channel: "tasks:changed",
        payload: { taskId: task.id, projectId: project.id },
      },
      { channel: "comments:changed", payload: { taskId: task.id } },
    ]);

    await harness.dispose();
  });

  it("corrects the attached row when a delegated thread becomes active immediately", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: {
        threads: {
          spawn: async () => ({ id: "thr_fast" }),
          get: async () =>
            makeThreadResponse({ id: "thr_fast", status: "active" }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Fast delegation",
      prefix: "FAST",
      color: "blue",
      linkedBbProjectId: "proj_bb",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Transition during spawn",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store);

    await harness.callRpc("delegate", {
      taskId: task.id,
      presetId: preset.id,
    });

    expect(harness.sdk.callsTo("threads.get")).toEqual([
      [{ threadId: "thr_fast" }],
    ]);
    expect(store.tasks.listTaskThreads(task.id)).toEqual([
      expect.objectContaining({
        threadId: "thr_fast",
        liveStatus: "working",
      }),
    ]);

    await harness.dispose();
  });

  it("bounds delegated thread titles by display width", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: {
        threads: {
          spawn: async () => ({ id: "thr_wide_title" }),
          get: async () =>
            makeThreadResponse({ id: "thr_wide_title", status: "starting" }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Tasks plugin",
      prefix: "TASK",
      color: "blue",
      linkedBbProjectId: "proj_bb",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "调".repeat(100),
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store);

    await harness.callRpc("delegate", {
      taskId: task.id,
      presetId: preset.id,
    });

    const title = `TASK-1 · ${"调".repeat(55)}`;
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([
      [expect.objectContaining({ title })],
    ]);

    await harness.dispose();
  });

  it("spawns a new worktree from the configured branch on the configured machine", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: {
        threads: {
          spawn: async () => ({ id: "thr_worktree" }),
          get: async () =>
            makeThreadResponse({ id: "thr_worktree", status: "starting" }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Worktree delegation",
      prefix: "WT",
      color: "blue",
      linkedBbProjectId: "proj_demo",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Use a fresh checkout",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store, {
      environmentKind: "new-worktree",
      baseBranch: "release/next",
      machineId: "host_remote",
    });

    await harness.callRpc("delegate", {
      taskId: task.id,
      presetId: preset.id,
    });

    expect(harness.sdk.callsTo("threads.spawn")).toEqual([
      [
        expect.objectContaining({
          environment: {
            type: "host",
            hostId: "host_remote",
            workspace: {
              type: "managed-worktree",
              baseBranch: { kind: "named", name: "release/next" },
            },
          },
        }),
      ],
    ]);
    expect(harness.sdk.callsTo("system.config")).toEqual([]);

    await harness.dispose();
  });

  it("resolves the default machine and default branch for a worktree preset", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: {
        system: {
          config: async () => ({ primaryHostId: "host_primary" }),
        },
        threads: {
          spawn: async () => ({ id: "thr_default_worktree" }),
          get: async () =>
            makeThreadResponse({
              id: "thr_default_worktree",
              status: "starting",
            }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Default worktree target",
      prefix: "DWT",
      color: "blue",
      linkedBbProjectId: "proj_demo",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Use default worktree target",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store, {
      environmentKind: "new-worktree",
    });

    await harness.callRpc("delegate", {
      taskId: task.id,
      presetId: preset.id,
    });

    expect(harness.sdk.callsTo("system.config")).toEqual([[]]);
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([
      [
        expect.objectContaining({
          environment: {
            type: "host",
            hostId: "host_primary",
            workspace: {
              type: "managed-worktree",
              baseBranch: { kind: "default" },
            },
          },
        }),
      ],
    ]);

    await harness.dispose();
  });

  it("maps a rejected worktree target to a friendly typed delegation error", async () => {
    const spawnError = Object.assign(new Error("HTTP 404: Host not found"), {
      code: "host_not_found",
      status: 404,
    });
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: {
        threads: {
          spawn: async () => {
            throw spawnError;
          },
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Invalid target",
      prefix: "BAD",
      color: "blue",
      linkedBbProjectId: "proj_demo",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Reject bad machine",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store, {
      environmentKind: "new-worktree",
      baseBranch: "missing-branch",
      machineId: "host_missing",
    });

    await expect(
      harness.callRpc("delegate", {
        taskId: task.id,
        presetId: preset.id,
      }),
    ).rejects.toMatchObject({
      code: "handler_error",
      message:
        "Could not create a worktree on host_missing from missing-branch: Host not found",
    });

    await harness.dispose();
  });

  it("self-attaches an existing thread through taskThreadsAttach", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: {
        threads: {
          get: async () => ({
            id: "thr_existing",
            title: "𠮷".repeat(100),
            titleFallback: null,
            status: "active",
          }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Manual",
      prefix: "MAN",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Attach current worker",
    });
    registerDelegation(bb, store);

    await expect(
      harness.callRpc("taskThreadsAttach", {
        taskId: task.id,
        threadId: "thr_existing",
      }),
    ).resolves.toEqual({ threadId: "thr_existing" });
    expect(harness.sdk.callsTo("threads.get")).toEqual([
      [{ threadId: "thr_existing" }],
    ]);
    expect(store.tasks.listTaskThreads(task.id)).toEqual([
      expect.objectContaining({
        threadId: "thr_existing",
        presetName: "Attached",
        title: "𠮷".repeat(60),
        liveStatus: "working",
      }),
    ]);
    expect(harness.realtimeSignals).toEqual([
      { channel: "comments:changed", payload: { taskId: task.id } },
      { channel: "threads:changed", payload: { taskId: task.id } },
      {
        channel: "tasks:changed",
        payload: { taskId: task.id, projectId: project.id },
      },
    ]);

    await harness.dispose();
  });
});

describe("task thread detach", () => {
  it("detaches an attached thread through taskThreadsDetach and invalidates", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            title: `Worker ${threadId}`,
            titleFallback: null,
            status: threadId === "thr_dead" ? "error" : "idle",
          }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Manual",
      prefix: "MAN",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Respawned work",
    });
    const otherTask = store.tasks.createTask({
      projectId: project.id,
      title: "Other work",
    });
    registerDelegation(bb, store);

    await harness.callRpc("taskThreadsAttach", {
      taskId: task.id,
      threadId: "thr_dead",
    });
    await harness.callRpc("taskThreadsAttach", {
      taskId: task.id,
      threadId: "thr_live",
    });
    await harness.callRpc("taskThreadsAttach", {
      taskId: otherTask.id,
      threadId: "thr_dead",
    });
    harness.realtimeSignals.length = 0;

    await expect(
      harness.callRpc("taskThreadsDetach", {
        taskId: task.id,
        threadId: "thr_dead",
      }),
    ).resolves.toEqual({ threadId: "thr_dead" });

    expect(
      store.tasks.listTaskThreads(task.id).map((thread) => thread.threadId),
    ).toEqual(["thr_live"]);
    expect(
      store.tasks
        .listTaskThreads(otherTask.id)
        .map((thread) => thread.threadId),
    ).toEqual(["thr_dead"]);
    expect(harness.realtimeSignals).toEqual([
      { channel: "comments:changed", payload: { taskId: task.id } },
      { channel: "threads:changed", payload: { taskId: task.id } },
      {
        channel: "tasks:changed",
        payload: { taskId: task.id, projectId: project.id },
      },
    ]);

    await expect(
      harness.callRpc("taskThreadsDetach", {
        taskId: task.id,
        threadId: "thr_dead",
      }),
    ).rejects.toThrow(`Thread thr_dead is not attached to ${task.key}`);

    await harness.dispose();
  });
});

describe("delegation seed prompt", () => {
  it("captures task context and the complete report-back contract", () => {
    const project: Project = {
      id: "01J00000000000000000000001",
      name: "Tasks plugin",
      prefix: "TASK",
      nextTaskNumber: 4,
      color: "blue",
      folderId: null,
      linkedBbProjectId: "proj_tasks",
      createdAt: "2026-07-15T17:00:00.000Z",
    };
    const task: Task = {
      id: "01J00000000000000000000002",
      projectId: project.id,
      number: 1,
      key: "TASK-1",
      title: "Delegate work",
      progressNote: null,
      progressKind: null,
      progressUpdatedAt: null,
      progressUpdatedBy: null,
      description:
        "Implement **preset-driven** delegation.\n\nKeep the prompt useful.",
      status: "todo",
      priority: "high",
      dueDate: null,
      parentTaskId: null,
      type: "task",
      epicId: null,
      position: 1_024,
      createdAt: "2026-07-15T17:01:00.000Z",
      updatedAt: "2026-07-15T17:01:00.000Z",
    };
    const subtask: Task = {
      ...task,
      id: "01J00000000000000000000003",
      number: 2,
      key: "TASK-2",
      title: "Add focused tests",
      status: "in_progress",
      parentTaskId: task.id,
    };
    const comments: Comment[] = [
      {
        id: "01J00000000000000000000004",
        taskId: task.id,
        kind: "user",
        authorName: "Sawyer",
        presetName: null,
        threadId: null,
        body: "Preserve the existing domain path.",
        notifiedCount: 0,
        createdAt: "2026-07-15T17:02:00.000Z",
      },
      {
        id: "01J00000000000000000000005",
        taskId: task.id,
        kind: "agent",
        authorName: "Worker",
        presetName: "Sonnet · high",
        threadId: "thr_prior",
        body: "The schema study is complete.",
        notifiedCount: 0,
        createdAt: "2026-07-15T17:03:00.000Z",
      },
    ];

    expect(
      buildSeedPrompt({
        task,
        project,
        subtasks: [subtask],
        attachments: [
          {
            id: "01J00000000000000000000006",
            fileName: "delegation-notes.md",
          },
        ],
        recentComments: comments,
        presetInstructions: "Prefer focused changes.",
        extraInstructions: "Run the backend gates.",
      }),
    ).toMatchInlineSnapshot(`
      "<!-- work-board-task:01J00000000000000000000002 -->
      # TASK-1 · Delegate work

      ## Description

      Implement **preset-driven** delegation.

      Keep the prompt useful.

      ## Project context

      - Name: Tasks plugin
      - Linked bb project: proj_tasks

      ## Sub-tasks

      - TASK-2 · Add focused tests (in_progress)

      ## Session role

      After your start is confirmed, run bb work-board preflight TASK-1 --with-dependencies once: it reports your recorded role, plan state, waits and dependency links. After an attach or a role change, check again with preflight TASK-1. For project role guidance use bb work-board show TASK-1 --brief --role-guidance; use show --brief if you need the description.

      ## Attachments

      - delegation-notes.md · 01J00000000000000000000006
        Fetch with: bb work-board attachment get 01J00000000000000000000006 --out <path>

      ## Recent comments

      ### Sawyer · user · 2026-07-15T17:02:00.000Z

      Preserve the existing domain path.

      ### Worker · agent · 2026-07-15T17:03:00.000Z

      The schema study is complete.

      ## Report-back contract

      You are working on task TASK-1; this thread is attached to it and activity is tracked automatically. Keep Current state up to date with bb work-board update TASK-1 --progress "..." (done, next, waiting for): the owner reads it on the card. Post results and evidence as comments (bb work-board comment TASK-1 --body ...) and attach artifacts. When you need the owner, ask on the task with bb work-board question add TASK-1 --kind decision|check (steps in --step), not in chat or a comment. When done, move the task to In Review (bb work-board update TASK-1 --status in_review). If this thread has a parent thread, report through the queue with bb work-board report TASK-1 --kind ready|question|blocker --body "...". Use ready for handoff, question or blocker with --need "<what the parent must decide or do>". For example, after approval use bb work-board report TASK-1 --kind ready --body "Approved; ready for release." INFO is accepted but not delivered. Routine status belongs in Current state and wakes nobody.

      ## Preset instructions

      Prefer focused changes.

      ## Additional instructions

      Run the backend gates.
      "
    `);
    const statuses = [...DEFAULT_TASK_STATUSES, { id: "code_review", name: "Code review" }];
    const custom = buildSeedPrompt({ task, project: { ...project, statuses, workflowPolicy: getWorkflowPolicy({ workflowPolicy: { reviewStatus: "code_review" } }) }, subtasks: [], attachments: [], recentComments: [], presetInstructions: "" });
    expect(custom).toContain("When done, move the task to Code review (bb work-board update TASK-1 --status code_review).");
    const noReview = buildSeedPrompt({ task, project: { ...project, statuses, workflowPolicy: getWorkflowPolicy({ workflowPolicy: { reviewStatus: null } }) }, subtasks: [], attachments: [], recentComments: [], presetInstructions: "" });
    expect(noReview).toContain("--status <id>; ids: backlog, todo, in_progress, in_review, done, canceled, code_review).");
  });

  it("parents the spawned thread only when the caller thread is given", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: { threads: { spawn: async () => ({ id: "thr_child" }) } },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Tasks plugin",
      prefix: "TASK",
      color: "blue",
      linkedBbProjectId: "proj_bb",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Parent me",
      description: "",
      status: "todo",
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store);

    await harness.callRpc("delegate", { taskId: task.id, presetId: preset.id });
    await harness.callRpc("delegate", {
      taskId: task.id,
      presetId: preset.id,
      parentThreadId: "thr_lead",
    });
    await harness.callRpc("delegate", {
      taskId: task.id,
      presetId: preset.id,
      parentThreadId: "thr_lead",
      parentNotifications: "stuck",
    });

    const [ui, parented, quiet] = harness.sdk
      .callsTo("threads.spawn")
      .map(([args]) => args as Record<string, unknown>);
    expect(ui).not.toHaveProperty("parentThreadId");
    expect(ui).not.toHaveProperty("parentNotifications");
    expect(parented).toMatchObject({ parentThreadId: "thr_lead" });
    expect(parented).not.toHaveProperty("parentNotifications");
    expect(quiet).toMatchObject({
      parentThreadId: "thr_lead",
      parentNotifications: "stuck",
    });
  });
});
