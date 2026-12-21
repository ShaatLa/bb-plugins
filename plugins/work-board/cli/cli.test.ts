import { isUtf8 } from "node:buffer";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";

import { createStore } from "../api";
import plugin from "../server";
import { legacyBoard } from "../db/legacy-schedule-fixture";
import { registerTasksCli } from "./index";
import { prStatusPlugin } from "../test-fixtures.js";

vi.mock("../attachments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../attachments")>();
  const saveAttachmentFromBytes: typeof actual.saveAttachmentFromBytes = async (
    store,
    bytes,
    options,
  ) => {
    if (options.fileName === "boom.bin") {
      throw new Error("simulated blob write failure");
    }
    return actual.saveAttachmentFromBytes(store, bytes, options);
  };
  return { ...actual, saveAttachmentFromBytes };
});

function localFilesSdk() {
  return {
    read: async ({ path }: { path: string }) => {
      const stats = await stat(path).catch(() => null);
      if (!stats?.isFile()) throw new Error(`Path does not exist: ${path}`);
      if (stats.size > 25 * 1024 * 1024) {
        throw new Error(
          `File size ${stats.size} bytes exceeds the 25 MB limit`,
        );
      }
      const contents = await readFile(path);
      const contentEncoding = isUtf8(contents) ? "utf8" : "base64";
      return {
        path,
        content: contents.toString(contentEncoding),
        contentEncoding,
        sizeBytes: stats.size,
      };
    },
    write: async ({
      path,
      content,
      contentEncoding,
      createParents,
    }: {
      path: string;
      content: string;
      contentEncoding?: "utf8" | "base64";
      createParents?: boolean;
    }) => {
      if (createParents) await mkdir(dirname(path), { recursive: true });
      await writeFile(path, Buffer.from(content, contentEncoding ?? "utf8"));
      return { outcome: "written", path };
    },
  };
}

function stdout(result: {
  exitCode: number;
  stdout: string;
  stderr: string;
}): string {
  expect(result, result.stderr).toMatchObject({ exitCode: 0, stderr: "" });
  return result.stdout;
}

describe("bb work-board CLI", () => {
  it("keeps retired settings readable through CLI and RPC without restoring writes", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    try {
      await plugin(bb);
      const store = createStore(bb);
      const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
      for (const key of ["checkReceipt", "checkReadiness", "doneRequiresReview", "doneFromStatuses"]) {
        const args = ["config", "get", key, "--project", "EXA"];
        expect(JSON.parse(stdout(await harness.runCli([...args, "--json"])))).toEqual({ projectId: project.id, values: { [key]: null } });
        expect(stdout(await harness.runCli(args)).trim()).toBe(`${key}=null`);
        expect(await harness.callRpc("config.get", { projectId: project.id, key })).toEqual({ projectId: project.id, values: { [key]: null } });
        await expect(harness.callRpc("config.get", { projectId: "missing", key })).rejects.toThrow(/Project not found/);
        await expect(harness.callRpc("config.set", { projectId: project.id, key, value: "on" })).rejects.toThrow(/Unknown setting/);
        expect((await harness.runCli(["config", "set", key, "on", "--project", "EXA"])).exitCode).toBe(1);
      }
      const all = await harness.callRpc("config.get", { projectId: project.id }) as { values: Record<string, unknown> };
      expect(all.values).not.toHaveProperty("checkReceipt");
      expect(all.values).toHaveProperty("planning");
      await expect(harness.callRpc("config.get", { projectId: project.id, key: "unknown" })).rejects.toThrow(/Unknown setting/);
      expect((await harness.runCli(["config", "get", "unknown", "--project", "EXA"])).exitCode).toBe(1);
      expect((await harness.runCli(["config", "get", "checkReceipt", "--project", "MISSING"])).exitCode).toBe(1);
    } finally { await harness.dispose(); }
  });

  it("accepts --include-scheduled as a no-op when listing former results", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    try {
      const fixture = legacyBoard(bb.storage.database());
      await plugin(bb);
      const args = ["list", "--project", "EXA", "--search", "One-time result", "--include-archived"];
      const paging = ["--limit", "500", "--json"];
      const result = stdout(await harness.runCli([...args, "--include-scheduled", ...paging]));
      expect(result).toBe(stdout(await harness.runCli([...args, ...paging])));
      expect(JSON.parse(result).tasks).toMatchObject([{ id: fixture.once }]);
    } finally {
      await harness.dispose();
    }
  });

  it("updates project archiving and idle thresholds independently", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    try {
      await plugin(bb);
      const store = createStore(bb);
      const first = store.tasks.createProject({ name: "One", prefix: "ONE", color: "blue" });
      const other = store.tasks.createProject({ name: "Two", prefix: "TWO", color: "red" });
      const result = await harness.runCli(["project", "update", "ONE", "--auto-archive", "14", "--stale-idle", "off", "--json"]);
      expect(result, result.stderr).toMatchObject({ exitCode: 0 });
      expect(JSON.parse(result.stdout)).toMatchObject({ project: { id: first.id, autoArchiveAfterDays: "14", staleIdleMinutes: "off" } });
      expect(store.tasks.getProject(other.id)).toMatchObject({ autoArchiveAfterDays: "off", staleIdleMinutes: "45" });
      expect((await harness.runCli(["project", "update", "ONE", "--auto-archive", "1"])).exitCode).toBe(1);
    } finally {
      await harness.dispose();
    }
  });

  it("configures project status notifications and validates the option", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    try {
      await plugin(bb);
      const store = createStore(bb);
      const project = store.tasks.createProject({ name: "One", prefix: "ONE", color: "blue" });
      const result = await harness.runCli(["project", "update", "ONE", "--status-notifications", "done", "--json"]);
      expect(result, result.stderr).toMatchObject({ exitCode: 0 });
      expect(JSON.parse(result.stdout)).toMatchObject({ project: { id: project.id, statusNotifications: "done" } });
      expect((await harness.runCli(["project", "update", "ONE", "--status-notifications", "sometimes"])).exitCode).toBe(1);
      expect((await harness.runCli(["project", "update", "ONE", "--status-notifications", "off"])).exitCode).toBe(0);
      expect(store.tasks.getProject(project.id)?.statusNotifications).toBe("off");
    } finally {
      await harness.dispose();
    }
  });

  it("lists seed-demo in help while retaining the explicit confirmation guard", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);

    expect(stdout(await harness.runCli(["--help"]))).toContain(
      "bb work-board seed-demo            Create sample folders, projects, labels, tasks, and comments",
    );
    await expect(harness.runCli(["seed-demo"])).resolves.toMatchObject({
      exitCode: 1,
      stderr: "seed-demo creates sample data; re-run with --yes\n",
    });
    expect(stdout(await harness.runCli(["seed-demo", "--help"]))).toContain(
      "--yes",
    );

    await harness.dispose();
  });

  it("indexes new comments across kinds and reads full comments with attachments", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Index", prefix: "IDX", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Index" });
    const first = store.tasks.createComment({ taskId: task.id, body: "first", kind: "user", authorName: "Owner" });
    const system = store.tasks.createComment({ taskId: task.id, body: "system", kind: "system", authorName: "System" });
    const body = "é \n" + "long ".repeat(60);
    const last = store.tasks.createComment({ taskId: task.id, body, kind: "agent", authorName: "Agent" });
    const tail = store.tasks.createComment({ taskId: task.id, body: "tail", kind: "system", authorName: "System" });
    const attachment = store.tasks.createAttachment({ commentId: last.id, fileName: "note.txt", mime: "text/plain", sizeBytes: 4, blobPath: "fixture-note", isImage: false });
    const list = async (...args: string[]) => JSON.parse(stdout(await harness.runCli(["comment", "list", task.key, ...args, "--json"])));
    expect(await list()).toMatchObject({ hiddenSystem: 2, latestCommentId: tail.id, comments: [{ id: first.id }, { id: last.id }] });
    expect(await list("--after", first.id, "--limit", "1")).toMatchObject({ comments: [{ id: last.id }], nextCursor: null });
    expect(await list("--cursor", system.id)).toMatchObject({ comments: [{ id: first.id }] });
    expect(await list("--after", system.id, "--cursor", tail.id)).toMatchObject({ comments: [{ id: last.id }], nextCursor: null });
    expect(await list("--after", tail.id)).toMatchObject({ comments: [], latestCommentId: tail.id });
    expect(await list("--kind", "system")).toMatchObject({ hiddenSystem: 0, comments: [{ id: system.id }, { id: tail.id }] });
    for (const option of ["--after", "--cursor"]) {
      const failure = await harness.runCli(["comment", "list", task.key, option, "unknown"]);
      expect(failure.exitCode).toBe(1);
      expect(failure.stderr).toContain(`restart without ${option}`);
    }
    const preview = await list("--preview", "--after", first.id);
    expect(preview.comments).toEqual([{ id: last.id, createdAt: last.createdAt, kind: "agent", author: "Agent", bytes: Buffer.byteLength(body), preview: body.replace(/\s+/g, " ").trim().slice(0, 200), truncated: true }]);
    expect(preview.more.comment).toBe("bb work-board comment show <ID>");
    expect((await list("--preview", "--cursor", system.id)).comments[0].truncated).toBe(false);
    const full = JSON.parse(stdout(await harness.runCli(["comment", "show", last.id, "--json"])));
    expect(full).toMatchObject({ comment: { id: last.id, body, threadTitle: null, provider: null }, attachments: [{ id: attachment.id, fileName: "note.txt", sizeBytes: 4 }] });
    expect(stdout(await harness.runCli(["show", task.key]))).toContain(`Latest comment: ${tail.id}`);
    expect(JSON.parse(stdout(await harness.runCli(["show", task.key, "--brief", "--json"])))).toMatchObject({ latestCommentId: tail.id });
    expect(stdout(await harness.runCli(["comment", "list", task.key, "--preview"]))).toContain("PREVIEW");
    await harness.dispose();
  });

  it("prints the new question ID before warnings and distinguishes a refusal", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    try {
      await plugin(bb);
      await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
      await harness.runCli(["create", "--project", "EXA", "--title", "Example task"]);
      const add = ["question", "add", "EXA-1", "--kind", "check", "--prompt"];
      const list = async () => JSON.parse(stdout(await harness.runCli(["question", "list", "EXA-1", "--json"]))).questions;
      const prompt = "Does the example show the expected result? " + "The example includes details. ".repeat(10);
      const added = stdout(await harness.runCli([...add, prompt]));
      const [saved] = await list();
      expect(added.split("\n")[0]).toBe(`Added question ${saved.id}`);
      expect(added).toContain("\nWarning: The question is long.");
      const duplicate = stdout(await harness.runCli([...add, prompt]));
      expect(duplicate).toContain(`\nWarning: Check ${saved.id}`);
      const invalid = "Check https://example.com/first and https://example.com/second";
      const refusal = await harness.runCli([...add, invalid]);
      expect(refusal.exitCode).toBe(1);
      expect(refusal.stdout).not.toContain("Added question");
      expect(refusal.stderr).toContain("Question not added: A question may carry at most one link");
      expect(await list()).toHaveLength(2);
      const json = JSON.parse(stdout(await harness.runCli([...add, prompt, "--json"])));
      expect(json.question.id).toBeTruthy();
      expect(json.warnings.some((warning: string) => warning.startsWith("The question is long."))).toBe(true);
    } finally {
      await harness.dispose();
    }
  });

  it("keeps a check's steps with the question and replaces them on update", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Steps", "--prefix", "STP"]);
    await harness.runCli(["create", "--project", "STP", "--title", "Steps"]);
    const question = JSON.parse(stdout(await harness.runCli(["question", "add", "STP-1", "--kind", "check", "--prompt", "Does the form save?", "--step", "Open the form", "--step", "Press Save", "--json"]))).question;
    expect(question.steps).toEqual(["Open the form", "Press Save"]);
    const kept = JSON.parse(stdout(await harness.runCli(["question", "update", "STP-1", "--question", question.id, "--revision", String(question.revision), "--prompt", "Does the form save twice?", "--json"]))).question;
    expect(kept.steps).toEqual(["Open the form", "Press Save"]);
    const replaced = JSON.parse(stdout(await harness.runCli(["question", "update", "STP-1", "--question", question.id, "--revision", String(kept.revision), "--step", "Press Save twice", "--json"]))).question;
    expect(replaced).toMatchObject({ prompt: "Does the form save twice?", steps: ["Press Save twice"] });
    await harness.dispose();
  });

  it("compacts answered questions and names the full history command", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Questions", "--prefix", "CMP"]);
    await harness.runCli(["create", "--project", "CMP", "--title", "Questions"]);
    const question = JSON.parse(stdout(await harness.runCli(["question", "add", "CMP-1", "--prompt", "Choose\nnow", "--option", "One", "--option", "Two", "--multiple",  "--json"]))).question;
    const result = await harness.runCli(["question", "answer", "CMP-1", "--question", question.id, "--answer", question.options[0].id, "--answer", question.options[1].id, "--text", "Details", "--revision", String(question.revision)]);
    expect(result.exitCode).toBe(0);
    await harness.runCli(["question", "add", "CMP-1", "--prompt", "Open question", "--option", "Yes", "--option", "No"]);
    const evidence = await harness.runCli(["comment", "CMP-1", "--kind", "review", "--pr", "1", "--head", "a".repeat(40), "--verdict", "approve", "--thread", "thr_reviewer", "--body", "Reviewed"]);
    expect(stdout(await harness.runCli(["comment", "CMP-1", "--kind", "review", "--head", "b".repeat(40), "--verdict", "changes", "--thread", "thr_reviewer", "--body", "Pre-PR review", "--json"]))).toContain('"verdict":"changes"');
    expect(evidence.exitCode).toBe(0);
    const brief = JSON.parse(stdout(await harness.runCli(["show", "CMP-1", "--brief", "--json"])));
    expect(brief.questions[0]).toEqual({ id: question.id, prompt: "Choose\nnow", kind: "decision", askedByThread: question.askedByThread, answer: "One; Two; Details", answeredBy: expect.any(String), updatedAt: expect.any(String), verdict: null });
    expect(brief.more.questions).toBe("bb work-board question list CMP-1");
    expect(brief.more.evidence).toBe("bb work-board evidence CMP-1");
    expect(brief.more.comments).toContain("--kind system");
    expect(brief.questions[1]).toMatchObject({ prompt: "Open question", selectedOptionIds: [] });
    expect(brief.questions[1]).not.toHaveProperty("history");
    const text = stdout(await harness.runCli(["show", "CMP-1", "--brief"]));
    expect(text).toContain(`✓ Choose now → One; Two; Details (${question.id})`);
    expect(text).toContain("bb work-board question list CMP-1");
    expect(JSON.parse(stdout(await harness.runCli(["question", "list", "CMP-1", "--json"]))).questions[0].history.length).toBeGreaterThan(0);
    await harness.dispose();
  });

  it("sets, clears and reads progress files while refusing secrets and oversized notes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "progress-cli-"));
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { files: localFilesSdk() } });
    try {
      await plugin(bb);
      await harness.runCli(["project", "create", "--name", "Progress", "--prefix", "PRG"]);
      await harness.runCli(["create", "--project", "PRG", "--title", "Progress"]);
      const update = async (...args: string[]) => harness.runCli(["update", "PRG-1", ...args, "--json"]);
      const saved = JSON.parse(stdout(await update("--progress", "Done; next: review"))).task;
      expect(saved).toMatchObject({ progressNote: "Done; next: review", progressUpdatedBy: "cli", status: "backlog" });
      expect(saved.progressUpdatedAt).toEqual(expect.any(String));
      for (const mode of [[], ["--brief"]]) {
        const shown = JSON.parse(stdout(await harness.runCli(["show", "PRG-1", ...mode, "--json"])));
        expect(shown.task.progressNote).toBe(saved.progressNote);
        expect(shown.commentCount).toBe(0);
        expect(stdout(await harness.runCli(["show", "PRG-1", ...mode]))).toContain("Current state (updated");
      }
      const file = join(dir, "state.md");
      await writeFile(file, "From file");
      expect(JSON.parse(stdout(await update("--progress-file", file))).task.progressNote).toBe("From file");
      expect((await update("--progress", "é".repeat(2049))).stderr).toContain("4 KB");
      expect((await update("--progress", `ghp_${"a".repeat(36)}`)).exitCode).toBe(1);
      expect(JSON.parse(stdout(await update("--clear-progress"))).task).toMatchObject({ progressNote: null, progressUpdatedAt: null, progressUpdatedBy: null });
      expect((await update("--clear-progress", "--progress", "conflict")).exitCode).toBe(1);
      const agentUpdate = await harness.runCli(["update", "PRG-1", "--progress", "Handoff", "--json"], { threadId: "thr_responsible" });
      expect(JSON.parse(stdout(agentUpdate)).task.progressUpdatedBy).toBe("thr_responsible");
    } finally { await harness.dispose(); await rm(dir, { recursive: true, force: true }); }
  });

  it("reports ready, question or blocker as Current state, attaches the card's session and wakes only its parent", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Report", "--prefix", "REP"]);
    await harness.runCli(["create", "--project", "REP", "--title", "Report"]);
    const parents: Record<string, string | null> = { thr_child: "thr_parent", thr_helper: "thr_child", thr_orphan: null, thr_parent: null };
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => ({ id: threadId, title: threadId, status: "active", parentThreadId: parents[threadId] ?? null, archivedAt: null, deletedAt: null }) as never);
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.send", async () => ({}) as never);
    const report = (thread: string | undefined, ...args: string[]) => harness.runCli(["report", "REP-1", ...args], thread ? { threadId: thread } : {});
    const card = async () => JSON.parse(stdout(await harness.runCli(["show", "REP-1", "--json"]))).task;
    const comments = async () => JSON.parse(stdout(await harness.runCli(["comment", "list", "REP-1", "--json"]))).comments;
    const sessions = async () => JSON.parse(stdout(await harness.runCli(["threads", "REP-1", "--json"]))).taskThreads.map((link: { threadId: string }) => link.threadId);
    vi.stubEnv("BB_THREAD_ID", "");
    try {
      expect(stdout(await report("thr_child", "--kind", "ready", "--body", "Merged as abc"))).toContain("Reported ready on REP-1 to @thread:thr_parent; Current state replaced");
      expect(harness.sdk.callsTo("threads.send")).toEqual([[expect.objectContaining({
        threadId: "thr_parent",
        mode: "queue-if-active",
        input: [expect.objectContaining({ text: expect.stringMatching(/^\[bb message from plugin:work-board\]\n\n\*\*REP-1 · READY\*\* from @thread:thr_child\n\nMerged as abc/) })],
      })]]);
      expect(await card()).toMatchObject({ progressNote: "**READY**\n\nMerged as abc", progressUpdatedBy: "thr_child" });
      expect(await sessions()).toEqual(["thr_child"]);
      // The report itself never reaches the card log.
      expect(await comments()).toEqual([]);

      // Pin the successful receipt as well as the existing human and transport fixtures above.
      expect(JSON.parse(stdout(await report("thr_child", "--kind", "ready", "--body", "Merged as abc", "--json")))).toEqual({
        parentThreadId: "thr_parent", notified: true, stateUpdated: true, attached: false, warnings: [],
      });

      // A helper of the attached session only wakes that session.
      expect(stdout(await report("thr_helper", "--kind", "blocker", "--need", "Rerun CI.", "--body", "Flaky test"))).toBe("Reported blocker on REP-1 to @thread:thr_child");
      expect((await card()).progressNote).toBe("**READY**\n\nMerged as abc");
      expect(await sessions()).toEqual(["thr_child"]);

      for (const [thread, args, error] of [
        ["thr_orphan", ["--kind", "blocker", "--need", "x", "--body", "x"], "no parent thread"],
        [undefined, ["--kind", "question", "--need", "x", "--body", "x"], "inside a bb thread"],
        ["thr_child", ["--kind", "progress", "--body", "x"], ""],
      ] as const) {
        const failed = await report(thread, ...args);
        expect(failed.exitCode).toBe(1);
        expect(failed.stderr).toContain(error);
      }
      expect(await comments()).toEqual([]);

      // A question or blocker that asks nothing is refused before anything is delivered.
      const sends = harness.sdk.callsTo("threads.send").length;
      for (const need of [[], ["--need", "  "], ...["Nothing unless you want to look", "none", "No action needed.", "N/A", "-"].map((text) => ["--need", text])]) {
        const refused = await report("thr_child", "--kind", "question", ...need, "--body", "Status update");
        expect(refused.exitCode).not.toBe(0);
        expect(refused.stderr).toMatch(/needs --need|must ask the recipient/);
        expect(refused.stderr).toContain("update KEY --progress");
      }
      expect(harness.sdk.callsTo("threads.send")).toHaveLength(sends);
      expect((await card()).progressNote).toBe("**READY**\n\nMerged as abc");

      for (const need of ["Nonetheless pick A.", "- Pick A or B."])
        expect((await report("thr_child", "--kind", "blocker", "--need", need, "--body", "x")).exitCode).toBe(0);
      const asked = await report("thr_child", "--kind", "question", "--need", "Pick option A or B.", "--body", "Details");
      expect(asked.exitCode).toBe(0);
      expect((harness.sdk.callsTo("threads.send").at(-1)![0] as { input: { text: string }[] }).input[0]!.text).toMatch(/^\[bb message from plugin:work-board\]\n\n\*\*REP-1 · QUESTION\*\* from @thread:thr_child\n\nNeeded: Pick option A or B\.\n\nDetails/);
      expect((await card()).progressNote).toBe("**QUESTION**\n\nNeeded: Pick option A or B.\n\nDetails");

      const long = await report("thr_child", "--kind", "question", "--need", "Decide.", "--body", "é".repeat(3000));
      expect(long.exitCode).toBe(0);
      const note = (await card()).progressNote as string;
      expect(Buffer.byteLength(note)).toBeLessThanOrEqual(4096);
      expect(note).toMatch(/^\*\*QUESTION\*\*\n\nNeeded: Decide\.\n\né+\n\n… \(cut; the full report went to @thread:thr_parent\)$/);

      harness.sdk.stub("threads.send", async () => { throw Object.assign(new Error("offline"), { status: 400 }); });
      const unsent = await report("thr_child", "--kind", "blocker", "--need", "Fix the runner.", "--body", "CI is red");
      expect(unsent.exitCode).toBe(1);
      expect(unsent.stderr).toContain("Saved the blocker report as Current state of REP-1, but could not wake parent thr_parent");
      expect((await card()).progressNote).toBe("**BLOCKER**\n\nNeeded: Fix the runner.\n\nCI is red");

      harness.sdk.stub("threads.send", async () => ({}) as never);
      await harness.runCli(["update", "REP-1", "--progress", "Working on it\nHandoff: /notes/example.md"], { threadId: "thr_child" });
      await report("thr_child", "--kind", "ready", "--body", "Done");
      expect((await card()).progressNote).toBe("Handoff: /notes/example.md\n\n**READY**\n\nDone");
    } finally { vi.unstubAllEnvs(); await harness.dispose(); }
  });

  it("switches action reports independently per project", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    try {
      await plugin(bb);
      for (const prefix of ["ONE", "TWO"]) {
        await harness.runCli(["project", "create", "--name", prefix, "--prefix", prefix]);
        await harness.runCli(["create", "--project", prefix, "--title", "Report"]);
      }
      harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => ({ id: threadId, title: threadId, status: "active", parentThreadId: threadId === "thr_child" ? "thr_parent" : null, archivedAt: null, deletedAt: null }) as never);
      harness.sdk.stub("threads.queuedMessages.list", async () => []);
      harness.sdk.stub("threads.send", async () => ({}) as never);
      for (const [kind, key] of [["ready", "notifyReadyReports"], ["question", "notifyQuestionReports"], ["blocker", "notifyBlockerReports"]] as const) {
        const get = async (project: string) => JSON.parse(stdout(await harness.runCli(["config", "get", key, "--project", project, "--json"]))).values[key];
        expect(await get("ONE")).toBe("on");
        expect((await harness.runCli(["config", "set", key, "off", "--project", "ONE"])).exitCode).toBe(0);
        expect(await get("ONE")).toBe("off");
        expect(await get("TWO")).toBe("on");
        const args = ["report", "ONE-1", "--kind", kind, "--body", "Details", ...(kind === "ready" ? [] : ["--need", "Please decide."]), "--json"];
        const before = harness.sdk.callsTo("threads.send").length;
        const off = JSON.parse(stdout(await harness.runCli(args, { threadId: "thr_child" })));
        expect(off).toMatchObject({ accepted: true, delivery: "suppressed_by_policy", notified: false });
        expect(harness.sdk.callsTo("threads.send")).toHaveLength(before);
        expect((await harness.runCli(["config", "set", key, "on", "--project", "ONE"])).exitCode).toBe(0);
        expect(JSON.parse(stdout(await harness.runCli(args, { threadId: "thr_child" })))).toMatchObject({ notified: true });
        expect(harness.sdk.callsTo("threads.send")).toHaveLength(before + 1);
      }
    } finally { await harness.dispose(); }
  });

  it("rechecks report policy after a queue read and never retries a lost write response", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    try {
      await plugin(bb);
      await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
      await harness.runCli(["create", "--project", "EXA", "--title", "Report"]);
      harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => ({ id: threadId, title: threadId, status: "active", parentThreadId: threadId === "thr_child" ? "thr_parent" : null, archivedAt: null, deletedAt: null }) as never);
      const set = (value: string) => harness.runCli(["config", "set", "notifyReadyReports", value, "--project", "EXA"]);
      const report = () => harness.runCli(["report", "EXA-1", "--kind", "ready", "--body", "Done"], { threadId: "thr_child" });
      harness.sdk.stub("threads.queuedMessages.list", async () => { await set("off"); return []; });
      const skipped = await report();
      expect(skipped.stdout).toContain("READY accepted; not delivered by policy");
      expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
      await set("on");
      harness.sdk.stub("threads.queuedMessages.list", async () => []);
      harness.sdk.stub("threads.send", async () => { throw new Error("lost response"); });
      const unknown = await report();
      expect(unknown.exitCode).toBe(1);
      expect(unknown.stderr).toContain("cannot be confirmed");
      expect(unknown.stderr).not.toContain("Queue it yourself");
      expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
      harness.sdk.stub("threads.queuedMessages.list", async () => [{ id: "queued_example", originPluginId: "work-board", state: "waiting", editable: true, updatedAt: 1, content: [{ type: "text", text: "Previous", mentions: [] }] }] as never);
      harness.sdk.stub("threads.queuedMessages.update", async () => { await set("off"); throw new Error("lost append response"); });
      const appendUnknown = await harness.runCli(["report", "EXA-1", "--kind", "ready", "--body", "Done", "--json"], { threadId: "thr_child" });
      expect(appendUnknown.exitCode).toBe(1);
      expect(JSON.parse(appendUnknown.stdout)).toMatchObject({ delivery: "unknown", notified: false });
      expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(1);
      expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
    } finally { await harness.dispose(); }
  });

  it("accepts info without delivery or card writes", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Reports", "--prefix", "REP"]);
    await harness.runCli(["create", "--project", "REP", "--title", "Report"]);
    await harness.runCli(["update", "REP-1", "--progress", "Continuing verification"]);
    const parents: Record<string, string> = { thr_child: "thr_parent", thr_other: "thr_parent" };
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => ({
      id: threadId, title: threadId, status: "active", parentThreadId: parents[threadId] ?? null,
      archivedAt: null, deletedAt: null,
    }) as never);
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.send", async () => ({}) as never);
    const report = (threadId: string, ...args: string[]) =>
      harness.runCli(["report", "REP-1", "--kind", "info", ...args], { threadId });
    const children = async () => JSON.parse(stdout(await harness.runCli(["threads", "REP-1", "--json"]))).taskThreads;
    const card = async () => JSON.parse(stdout(await harness.runCli(["show", "REP-1", "--json"]))).task;
    try {
      const current = await card();
      expect(JSON.parse(stdout(await report("thr_child", "--body", "CI passed", "--json")))).toEqual({
        parentThreadId: "thr_parent", accepted: true, delivery: "suppressed_by_policy", notified: false, stateUpdated: false, attached: false, warnings: [],
      });
      expect(stdout(await report("thr_other", "--body", "Review approved; release now"))).toBe("INFO accepted; not delivered by policy. Use update --progress for routine progress.");
      expect(JSON.parse(stdout(await report("thr_orphan", "--body", "News", "--json"))).parentThreadId).toBeNull();
      expect(harness.sdk.callsTo("threads.send")).toEqual([]);
      expect(harness.sdk.callsTo("threads.queuedMessages.list")).toEqual([]);
      expect(harness.sdk.callsTo("threads.queuedMessages.update")).toEqual([]);
      expect(await card()).toEqual(current);
      expect(await children()).toEqual([]);
      expect(JSON.parse(stdout(await harness.runCli(["comment", "list", "REP-1", "--json"]))).comments).toEqual([]);

      for (const [thread, args, expected] of [
        ["thr_child", ["--body", "   "], "must not be blank"],
        ["thr_child", ["--body", "é".repeat(2049)], "4,096 UTF-8 bytes"],
        ["thr_child", ["--body", `ghp_${"a".repeat(36)}`], "info report body"],
        ["thr_child", ["--body", "CI passed", "--need", "Merge"], "does not accept --need"],
      ] as const) {
        const refused = await report(thread, ...args);
        expect(refused.exitCode).toBe(1);
        expect(refused.stderr).toContain(expected);
      }
      expect(harness.sdk.callsTo("threads.send")).toEqual([]);
      expect(await card()).toEqual(current);
      expect(await children()).toEqual([]);
    } finally { await harness.dispose(); }
  });

  it("measures synthetic report delivery across two projects", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    for (const prefix of ["ONE", "TWO"]) {
      await harness.runCli(["project", "create", "--name", prefix, "--prefix", prefix]);
      await harness.runCli(["create", "--project", prefix, "--title", "Card"]);
    }
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => ({ id: threadId, parentThreadId: threadId === "thr_child" ? "thr_parent" : null, status: "idle", archivedAt: null, deletedAt: null }) as never);
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.send", async () => ({}) as never);
    try {
      const counts: Record<string, number> = {};
      for (const prefix of ["ONE", "TWO"]) for (const kind of ["info", "ready", "question", "blocker"]) {
        const before = harness.sdk.callsTo("threads.send").length;
        const args = ["report", `${prefix}-1`, "--kind", kind, "--body", "Approved; release now"];
        if (kind === "question" || kind === "blocker") args.push("--need", "Decide next step.");
        expect((await harness.runCli(args, { threadId: "thr_child" })).exitCode).toBe(0);
        counts[kind] = (counts[kind] ?? 0) + harness.sdk.callsTo("threads.send").length - before;
      }
      const info = process.env.REPORT_BASELINE === "1" ? 2 : 0;
      expect(counts).toEqual({ info, ready: 2, question: 2, blocker: 2 });
      console.log("Synthetic accepted host inputs by kind:", JSON.stringify(counts));
    } finally { await harness.dispose(); }
  });

  it("refuses a question or blocker while the reporter's own owner question on the card is fresh and open", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T10:00:00Z"));
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Wait", "--prefix", "WAI"]);
    await harness.runCli(["create", "--project", "WAI", "--title", "Card"]);
    const parents: Record<string, string | null> = { thr_child: "thr_parent", thr_other: "thr_parent", thr_parent: null };
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => ({ id: threadId, title: threadId, status: "active", parentThreadId: parents[threadId] ?? null, archivedAt: null, deletedAt: null }) as never);
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.send", async () => ({}) as never);
    const report = (thread: string, kind: string) => harness.runCli(["report", "WAI-1", "--kind", kind, "--need", "Decide.", "--body", "x"], { threadId: thread });
    vi.stubEnv("BB_THREAD_ID", "");
    try {
      const question = JSON.parse(stdout(await harness.runCli(["question", "add", "WAI-1", "--prompt", "Ship it?", "--option", "Yes", "--option", "No", "--json"], { threadId: "thr_child" }))).question;
      for (const kind of ["question", "blocker"]) {
        const refused = await report("thr_child", kind);
        expect(refused.exitCode).not.toBe(0);
        expect(refused.stderr).toContain("own owner question");
        expect(refused.stderr).toContain("update KEY --progress");
      }
      expect(harness.sdk.callsTo("threads.send")).toEqual([]);
      expect((await harness.runCli(["report", "WAI-1", "--kind", "info", "--body", "CI passed"], { threadId: "thr_child" })).exitCode).toBe(0);
      // Ready, progress and other threads are unaffected.
      expect((await report("thr_child", "ready")).exitCode).toBe(0);
      expect((await harness.runCli(["update", "WAI-1", "--progress", "Waiting"], { threadId: "thr_child" })).exitCode).toBe(0);
      expect((await report("thr_other", "blocker")).exitCode).toBe(0);
      // After 30 minutes the wait no longer blocks a report.
      vi.setSystemTime(new Date("2026-01-01T10:31:00Z"));
      expect((await report("thr_child", "question")).exitCode).toBe(0);
      // An answered question never blocks.
      vi.setSystemTime(new Date("2026-01-01T11:00:00Z"));
      const fresh = JSON.parse(stdout(await harness.runCli(["question", "add", "WAI-1", "--prompt", "Again?", "--option", "Yes", "--option", "No", "--json"], { threadId: "thr_child" }))).question;
      expect((await report("thr_child", "blocker")).exitCode).not.toBe(0);
      await harness.runCli(["question", "answer", "WAI-1", "--question", fresh.id, "--answer", fresh.options[0].id, "--revision", String(fresh.revision)]);
      expect((await report("thr_child", "blocker")).exitCode).toBe(0);
      expect(question.askedByThread).toBe("thr_child");
    } finally { vi.unstubAllEnvs(); vi.useRealTimers(); await harness.dispose(); }
  });

  it("attaches an unattached child session that writes Current state, but not a helper or a top-level thread", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Attach", "--prefix", "ATT"]);
    await harness.runCli(["create", "--project", "ATT", "--title", "Card"]);
    const parents: Record<string, string | null> = { thr_lead: "thr_manager", thr_worker: "thr_lead", thr_manager: null };
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => ({ id: threadId, title: threadId, status: "active", parentThreadId: parents[threadId] ?? null, archivedAt: null, deletedAt: null }) as never);
    const sessions = async () => JSON.parse(stdout(await harness.runCli(["threads", "ATT-1", "--json"]))).taskThreads.map((link: { threadId: string }) => link.threadId);
    const update = (thread: string, ...args: string[]) => harness.runCli(["update", "ATT-1", ...args], { threadId: thread });
    try {
      expect(stdout(await update("thr_manager", "--progress", "Queued"))).toBe("Updated ATT-1  Card");
      expect(stdout(await update("thr_lead", "--status", "in_progress"))).toBe("Updated ATT-1  Card");
      expect(await sessions()).toEqual([]);
      expect(stdout(await update("thr_lead", "--progress", "Working"))).toBe("Updated ATT-1  Card; attached thr_lead");
      expect(JSON.parse(stdout(await update("thr_worker", "--progress", "Helping", "--json")))).not.toHaveProperty("attached");
      expect(await sessions()).toEqual(["thr_lead"]);
    } finally { await harness.dispose(); }
  });

  it("reads and changes one project setting at a time", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Config", "--prefix", "CFG"]);
    const config = async (...args: string[]) => harness.runCli(["config", ...args, "--project", "CFG"]);
    try {
      expect(stdout(await config("get", "staleIdleMinutes"))).toBe("staleIdleMinutes=45");
      expect(stdout(await config("set", "staleIdleMinutes", "60"))).toBe("staleIdleMinutes=60");
      expect(stdout(await config("set", "git.prWaitIgnoredChecks", "example/ready-check, example/other"))).toBe('git.prWaitIgnoredChecks=["example/ready-check","example/other"]');
      expect(stdout(await config("set", "git.pollMinutes", "10"))).toBe("git.pollMinutes=10");
      const all = JSON.parse(stdout(await config("get", "--json"))).values;
      expect(all).toMatchObject({ staleIdleMinutes: "60", autoArchiveAfterDays: "off", "git.pollMinutes": 10, "git.prWaitIgnoredChecks": ["example/ready-check", "example/other"], "git.enabled": false });
      // The shared-file switch reads as an effective boolean: derived from the rules while the key is absent.
      expect(stdout(await config("get", "git.overlapEnabled"))).toBe("git.overlapEnabled=false");
      expect(stdout(await config("set", "git.overlapRules", '[{"pattern":"docs/**","match":"changed"}]'))).toBe('git.overlapRules=[{"pattern":"docs/**","match":"changed"}]');
      expect(stdout(await config("get", "git.overlapEnabled"))).toBe("git.overlapEnabled=true");
      expect(JSON.parse(stdout(await harness.runCli(["git-config", "--project", "CFG"]))).config).not.toHaveProperty("overlapEnabled");
      expect(stdout(await config("set", "git.overlapEnabled", "false"))).toBe("git.overlapEnabled=false");
      expect(JSON.parse(stdout(await config("get", "--json"))).values).toMatchObject({ "git.overlapEnabled": false, "git.overlapRules": [{ pattern: "docs/**", match: "changed" }] });
      expect(stdout(await config("set", "git.overlapEnabled", "true"))).toBe("git.overlapEnabled=true");
      // Whole-object Git configuration keeps working beside single keys.
      expect(JSON.parse(stdout(await harness.runCli(["git-config", "--project", "CFG"]))).config).toMatchObject({ pollMinutes: 10 });
      for (const args of [["set", "staleIdleMinutes", "7"], ["set", "git.pollMinutes", "0"], ["get", "unknown"], ["set", "name", "x"]]) {
        expect((await config(...args)).exitCode).toBe(1);
      }
      expect((await config("get", "unknown")).stderr).toContain("known: autoArchiveAfterDays");
    } finally { await harness.dispose(); }
  });

  it("lists the caller's open children with their cards and state notes", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Kids", "--prefix", "KID"]);
    await harness.runCli(["create", "--project", "KID", "--title", "First"]);
    await harness.runCli(["create", "--project", "KID", "--title", "Second"]);
    const thread = (id: string, extra: object = {}) => ({ id, title: id, titleFallback: null, status: "idle", parentThreadId: "thr_parent", archivedAt: null, deletedAt: null, updatedAt: 1, ...extra });
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => thread(threadId) as never);
    harness.sdk.stub("threads.list", async (query: { parentThreadId?: string; threadIds?: string[] }) =>
      (query.parentThreadId === "thr_parent" ? [thread("thr_a", { updatedAt: 2 }), thread("thr_b"), thread("thr_gone", { archivedAt: 5 })] : (query.threadIds ?? []).map((id) => thread(id))) as never);
    vi.stubEnv("BB_THREAD_ID", "");
    try {
      expect((await harness.runCli(["attach", "KID-1", "--thread", "thr_a"])).stderr).toBe("");
      await harness.runCli(["update", "KID-1", "--progress", "Tests green; next: PR"], { threadId: "thr_a" });
      expect((await harness.runCli(["attach", "KID-2", "--thread", "thr_a"])).stderr).toBe("");
      await harness.runCli(["update", "KID-2", "--status", "done"]);
      const shown = JSON.parse(stdout(await harness.runCli(["children", "--json"], { threadId: "thr_parent" })));
      expect(shown).toMatchObject({ parentThreadId: "thr_parent", truncated: false, children: [
        { threadId: "thr_a", cards: [{ key: "KID-1", progressNote: "Tests green; next: PR", progressUpdatedAt: expect.any(String) }] },
        { threadId: "thr_b", cards: [] },
      ] });
      expect(shown.children).toHaveLength(2);
      expect(shown.children[0]).toMatchObject({ cards: [{ key: "KID-1" }], hiddenFinishedCards: 1 });
      const all = JSON.parse(stdout(await harness.runCli(["children", "--all", "--json"], { threadId: "thr_parent" })));
      expect(all.children[0]).toMatchObject({ cards: [{ key: "KID-1" }, { key: "KID-2", status: "done" }], hiddenFinishedCards: 0 });
      const text = stdout(await harness.runCli(["children", "--thread", "thr_parent"]));
      expect(text).toContain("KID-1");
      expect(text).toContain("Tests green; next: PR");
      expect(text).toContain("(no linked cards)");
      expect(text).toContain("+1 Done/Canceled (--all)");
    } finally { vi.unstubAllEnvs(); await harness.dispose(); }
  });

  it("shows a brief task and pages its comments newest first", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Brief", "--prefix", "BRF"]);
    await harness.runCli(["create", "--project", "BRF", "--title", "Long card", "--description", "Keep this."]);
    for (const body of ["one", "two", "three"]) await harness.runCli(["comment", "BRF-1", "--body", body]);

    const brief = JSON.parse(stdout(await harness.runCli(["show", "BRF-1", "--brief", "--json"])));
    expect(brief).toMatchObject({ task: { description: "Keep this." }, comments: [], commentCount: 3, commentsOmitted: 3 });
    expect(brief).not.toHaveProperty("evidence");
    expect(stdout(await harness.runCli(["show", "BRF-1", "--brief"]))).toContain("3 of 3 comment(s) not shown; read them with `bb work-board comment list BRF-1 --kind user --kind agent --kind system`");
    const latest = JSON.parse(stdout(await harness.runCli(["show", "BRF-1", "--comments", "1", "--json"])));
    expect(latest.comments.map((comment: { body: string }) => comment.body)).toEqual(["three"]);
    expect(JSON.parse(stdout(await harness.runCli(["show", "BRF-1", "--json"]))).comments).toHaveLength(3);

    const first = JSON.parse(stdout(await harness.runCli(["comment", "list", "BRF-1", "--limit", "2", "--json"])));
    expect(first.comments.map((comment: { body: string }) => comment.body)).toEqual(["two", "three"]);
    expect(first.total).toBe(3);
    const second = JSON.parse(stdout(await harness.runCli(["comment", "list", "BRF-1", "--limit", "2", "--cursor", first.nextCursor, "--json"])));
    expect(second).toMatchObject({ comments: [{ body: "one" }], nextCursor: null });
    expect(JSON.parse(stdout(await harness.runCli(["comment", "list", "BRF-1", "--kind", "system", "--json"])))).toMatchObject({ comments: [], total: 0 });
    await expect(harness.runCli(["comment", "list", "BRF-1", "--cursor", "nope"])).resolves.toMatchObject({ exitCode: 1 });
    await harness.dispose();
  });

  it("runs create, list, show, update, and comment through case-insensitive key addressing", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: {
        threads: {
          get: async ({ threadId }) =>
            makeThreadResponse({
              id: threadId,
              title: "CLI provider worker",
              providerId: "codex",
              ...(threadId === "thr_broken" ? { status: "error" as const } : {}),
            }),
        },
        providers: {
          list: async () => [
            { id: "codex", displayName: "Codex", logoUrl: null },
          ],
        },
      },
    });
    await plugin(bb);

    const projectResult = await harness.runCli([
      "project",
      "create",
      "--name",
      "CLI Project",
      "--prefix",
      "CLI",
      "--json",
    ]);
    const projectPayload = JSON.parse(stdout(projectResult));
    expect(projectPayload).toMatchObject({
      project: { name: "CLI Project", prefix: "CLI" },
    });

    const labelResult = await harness.runCli([
      "label",
      "create",
      "--project",
      "cli",
      "--name",
      "Backend",
      "--json",
    ]);
    expect(JSON.parse(stdout(labelResult))).toMatchObject({
      label: { name: "Backend", projectId: projectPayload.project.id },
    });

    const createResult = await harness.runCli([
      "create",
      "--project",
      "cli",
      "--title",
      "Ship the canonical CLI",
      "--description",
      "Created from the test harness.",
      "--priority",
      "medium",
      "--label",
      "Backend",
      "--json",
    ]);
    const createPayload = JSON.parse(stdout(createResult));
    expect(createPayload).toMatchObject({
      task: {
        key: "CLI-1",
        title: "Ship the canonical CLI",
        priority: "medium",
      },
    });

    const listResult = await harness.runCli(["list", "--project", "CLI"]);
    expect(stdout(listResult)).toContain(
      "KEY    STATUS   PRIORITY  DUE  TITLE                   LABELS   AGENTS",
    );
    expect(listResult.stdout).toContain(
      "CLI-1  backlog  medium    -    Ship the canonical CLI  Backend  0",
    );

    const showResult = await harness.runCli(["show", "cli-1", "--json"]);
    const showPayload = JSON.parse(stdout(showResult));
    expect(showPayload).toMatchObject({
      task: { id: createPayload.task.id, key: "CLI-1" },
      project: { prefix: "CLI" },
      labels: [{ name: "Backend" }],
      subtasks: [],
      attachments: [],
      taskThreads: [],
      threadHealth: { failed: [], staleIdle: null },
      comments: [],
    });

    const store = createStore(bb);
    store.tasks.upsertTaskThread({ taskId: createPayload.task.id, threadId: "thr_broken", presetName: "p", title: "Broken", liveStatus: "failed" });
    expect(JSON.parse(stdout(await harness.runCli(["show", "cli-1", "--json"]))).threadHealth).toEqual({ failed: ["thr_broken"], staleIdle: null });
    expect(JSON.parse(stdout(await harness.runCli(["list", "--project", "CLI", "--json"]))).tasks[0].threadHealth).toEqual({ failed: ["thr_broken"], staleIdle: null });
    store.tasks.deleteTaskThread(store.tasks.listTaskThreads(createPayload.task.id)[0]!.id);

    const updateResult = await harness.runCli([
      "update",
      "cli-1",
      "--status",
      "in_progress",
      "--priority",
      "high",
      "--due",
      "2026-07-20",
      "--json",
    ]);
    expect(JSON.parse(stdout(updateResult))).toMatchObject({
      task: {
        id: createPayload.task.id,
        status: "in_progress",
        priority: "high",
        dueDate: "2026-07-20",
      },
    });

    const commentResult = await harness.runCli(
      ["comment", "CLI-1", "--body", "Ready for review.", "--json"],
      { threadId: "thr_cli_worker", projectId: "proj_bb" },
    );
    expect(JSON.parse(stdout(commentResult))).toMatchObject({
      comment: {
        taskId: createPayload.task.id,
        kind: "agent",
        authorName: "agent (thr_cli_worker)",
        threadId: "thr_cli_worker",
        body: "Ready for review.",
        notifiedCount: 0,
      },
    });

    const updatedShow = JSON.parse(
      stdout(await harness.runCli(["show", createPayload.task.id, "--json"])),
    );
    expect(updatedShow.comments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "system",
          body: "Status changed to In Progress by cli",
        }),
        expect.objectContaining({
          kind: "system",
          body: "Priority changed to High by cli",
        }),
        expect.objectContaining({
          kind: "agent",
          body: "Ready for review.",
          threadTitle: "CLI provider worker",
          provider: {
            id: "codex",
            name: "Codex",
            logoUrl: null,
            icon: null,
            strings: { iconTint: null },
          },
        }),
      ]),
    );

    const updatedShowTable = stdout(
      await harness.runCli(["show", createPayload.task.id]),
    );
    expect(updatedShowTable).toContain(
      "TIME                      KIND    AUTHOR               PROVIDER  BODY",
    );
    const agentRow = updatedShowTable
      .split("\n")
      .find((line) => line.includes("Ready for review."));
    expect(agentRow).toContain("agent");
    expect(agentRow).toContain("CLI provider worker");
    expect(agentRow).toContain("Codex");

    await harness.dispose();
  });

  it("moves a task to another project and still resolves its old key", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);

    for (const [name, prefix] of [
      ["Operations", "OPS"],
      ["Home", "HOME"],
    ]) {
      stdout(
        await harness.runCli([
          "project",
          "create",
          "--name",
          name!,
          "--prefix",
          prefix!,
        ]),
      );
    }
    stdout(
      await harness.runCli(["create", "--project", "OPS", "--title", "Wander"]),
    );

    expect(
      stdout(await harness.runCli(["move", "ops-1", "--project", "home"])),
    ).toBe("Moved OPS-1 to HOME-1  Wander");
    expect(
      JSON.parse(stdout(await harness.runCli(["show", "OPS-1", "--json"]))),
    ).toMatchObject({ task: { key: "HOME-1" } });
    expect(
      JSON.parse(
        stdout(
          await harness.runCli([
            "move",
            "OPS-1",
            "--project",
            "HOME",
            "--json",
          ]),
        ),
      ),
    ).toMatchObject({ task: { key: "HOME-1" }, previousKey: "HOME-1" });

    await harness.dispose();
  });

  it("assigns and promotes task parents by key or ID with stable JSON output", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);

    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "Hierarchy",
        "--prefix",
        "HIER",
      ]),
    );
    const parent = JSON.parse(
      stdout(
        await harness.runCli([
          "create",
          "--project",
          "HIER",
          "--title",
          "Parent",
          "--json",
        ]),
      ),
    ).task;
    const child = JSON.parse(
      stdout(
        await harness.runCli([
          "create",
          "--project",
          "HIER",
          "--title",
          "Child",
          "--json",
        ]),
      ),
    ).task;

    const assignedByKey = JSON.parse(
      stdout(
        await harness.runCli([
          "update",
          child.key,
          "--parent",
          parent.key.toLowerCase(),
          "--json",
        ]),
      ),
    );
    expect(assignedByKey).toEqual({
      task: expect.objectContaining({
        id: child.id,
        parentTaskId: parent.id,
      }),
    });

    const promoted = JSON.parse(
      stdout(
        await harness.runCli(["update", child.id, "--no-parent", "--json"]),
      ),
    );
    expect(promoted).toEqual({
      task: expect.objectContaining({
        id: child.id,
        parentTaskId: null,
      }),
    });

    const assignedById = JSON.parse(
      stdout(
        await harness.runCli([
          "update",
          child.key,
          "--parent",
          parent.id,
          "--json",
        ]),
      ),
    );
    expect(assignedById).toEqual({
      task: expect.objectContaining({
        id: child.id,
        parentTaskId: parent.id,
      }),
    });

    await harness.dispose();
  });

  it("rejects conflicting or invalid parent updates without mutation", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);

    for (const project of [
      { name: "Relationships", prefix: "REL" },
      { name: "Other project", prefix: "OTH" },
    ]) {
      stdout(
        await harness.runCli([
          "project",
          "create",
          "--name",
          project.name,
          "--prefix",
          project.prefix,
        ]),
      );
    }
    const taskInputs: Array<{
      project: string;
      title: string;
      parent?: string;
    }> = [
      { project: "REL", title: "Root" },
      { project: "REL", title: "Nested child", parent: "REL-1" },
      { project: "REL", title: "Movable root" },
      { project: "REL", title: "Movable child", parent: "REL-3" },
      { project: "OTH", title: "Other root" },
    ];
    for (const taskInput of taskInputs) {
      stdout(
        await harness.runCli([
          "create",
          "--project",
          taskInput.project,
          "--title",
          taskInput.title,
          ...(taskInput.parent ? ["--parent", taskInput.parent] : []),
        ]),
      );
    }

    const conflicting = await harness.runCli([
      "update",
      "REL-3",
      "--parent",
      "REL-1",
      "--no-parent",
    ]);
    expect(conflicting).toMatchObject({ exitCode: 1, stdout: "" });
    expect(conflicting.stderr).toContain(
      "--parent and --no-parent cannot be combined",
    );
    expect(conflicting.stderr).toContain(
      "Usage:\n  bb work-board update <key-or-id>",
    );
    await expect(harness.runCli(["update", "REL-3"])).resolves.toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "no task changes were provided\n",
    });
    await expect(
      harness.runCli(["update", "REL-3", "--parent", "REL-3"]),
    ).resolves.toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "A task cannot be its own parent\n",
    });
    await expect(
      harness.runCli(["update", "REL-3", "--parent", "OTH-1"]),
    ).resolves.toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "A sub-task must belong to the same project as its parent\n",
    });
    await expect(
      harness.runCli(["update", "REL-3", "--parent", "REL-2"]),
    ).resolves.toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "Tasks support at most one level of sub-tasks\n",
    });
    await expect(
      harness.runCli(["update", "REL-3", "--parent", "REL-1"]),
    ).resolves.toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "A task with sub-tasks cannot itself become a sub-task\n",
    });

    const unchanged = JSON.parse(
      stdout(await harness.runCli(["show", "REL-3", "--json"])),
    );
    expect(unchanged.task).toMatchObject({
      key: "REL-3",
      parentTaskId: null,
    });
    expect(unchanged.subtasks).toEqual([
      expect.objectContaining({
        key: "REL-4",
        parentTaskId: unchanged.task.id,
      }),
    ]);

    await harness.dispose();
  });

  it("sorts list output by priority or due date and rejects unknown sorts", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);

    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "Sorted",
        "--prefix",
        "SRT",
        "--json",
      ]),
    );
    const seed = [
      { title: "No priority", args: [] },
      {
        title: "High later",
        args: ["--priority", "high", "--due", "2026-08-01"],
      },
      {
        title: "High soon",
        args: ["--priority", "high", "--due", "2026-07-20"],
      },
      { title: "Urgent undated", args: ["--priority", "urgent"] },
    ];
    for (const task of seed) {
      stdout(
        await harness.runCli([
          "create",
          "--project",
          "SRT",
          "--title",
          task.title,
          ...task.args,
          "--json",
        ]),
      );
    }

    const byPriority = JSON.parse(
      stdout(
        await harness.runCli([
          "list",
          "--project",
          "SRT",
          "--sort",
          "priority",
          "--json",
        ]),
      ),
    );
    expect(
      byPriority.tasks.map((task: { title: string }) => task.title),
    ).toEqual(["Urgent undated", "High soon", "High later", "No priority"]);

    const byDue = JSON.parse(
      stdout(
        await harness.runCli([
          "list",
          "--project",
          "SRT",
          "--sort",
          "due",
          "--json",
        ]),
      ),
    );
    expect(byDue.tasks.map((task: { title: string }) => task.title)).toEqual([
      "High soon",
      "High later",
      "Urgent undated",
      "No priority",
    ]);

    const commaFiltered = JSON.parse(
      stdout(
        await harness.runCli([
          "list",
          "--project",
          "SRT",
          "--priority",
          "high,urgent",
          "--status",
          "backlog",
          "--json",
        ]),
      ),
    );
    expect(
      commaFiltered.tasks.map((task: { title: string }) => task.title).sort(),
    ).toEqual(["High later", "High soon", "Urgent undated"]);

    const invalid = await harness.runCli(["list", "--sort", "sideways"]);
    expect(invalid.exitCode).not.toBe(0);
    expect(invalid.stderr).toContain(
      "invalid value 'sideways' for --sort. Expected one of: manual, priority, due",
    );

    await harness.dispose();
  });

  it("traverses a project whose former single JSON response exceeds 64 KiB", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Large project",
      prefix: "BIG",
      color: "blue",
    });
    for (let index = 0; index < 180; index += 1) {
      store.tasks.createTask({
        projectId: project.id,
        title: `Large task ${String(index + 1).padStart(3, "0")}`,
        description: `Regression payload ${index} ${"x".repeat(512)}`,
        status: index % 2 === 0 ? "todo" : "in_progress",
        priority: index % 3 === 0 ? "high" : "none",
      });
    }
    expect(
      Buffer.byteLength(
        JSON.stringify({
          tasks: store.tasks.listTasks({ projectId: project.id }),
        }),
        "utf8",
      ),
    ).toBeGreaterThan(64 * 1024);

    const seen = new Set<string>();
    let cursor: string | null = null;
    let pageCount = 0;
    do {
      const result = await harness.runCli([
        "list",
        "--project",
        "BIG",
        "--sort",
        "priority",
        "--limit",
        "37",
        ...(cursor === null ? [] : ["--cursor", cursor]),
        "--json",
      ]);
      const page = JSON.parse(stdout(result)) as {
        tasks: Array<{ id: string }>;
        nextCursor: string | null;
        limit: number;
      };
      expect(page.limit).toBe(37);
      expect(page.tasks.length).toBeLessThanOrEqual(37);
      for (const task of page.tasks) {
        expect(seen.has(task.id)).toBe(false);
        seen.add(task.id);
      }
      cursor = page.nextCursor;
      pageCount += 1;
    } while (cursor !== null);

    expect(pageCount).toBe(5);
    expect(seen.size).toBe(180);

    const human = stdout(
      await harness.runCli(["list", "--project", "BIG", "--limit", "2"]),
    );
    expect(human).toContain("More results are available.");
    expect(human).toContain("--limit 2 --cursor ");

    const invalidLimit = await harness.runCli([
      "list",
      "--project",
      "BIG",
      "--limit",
      "501",
    ]);
    expect(invalidLimit.exitCode).toBe(1);
    expect(invalidLimit.stderr).toContain(
      "invalid value '501' for --limit. Expected an integer between 1 and 500",
    );

    await harness.dispose();
  });

  it("defaults create and list to the tracker project linked to CLI project context", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    const context = { projectId: "proj_linked" };

    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "Linked",
        "--prefix",
        "LINK",
        "--link-bb-project",
        context.projectId,
      ]),
    );
    const task = JSON.parse(
      stdout(
        await harness.runCli(
          ["create", "--title", "Uses project context", "--json"],
          context,
        ),
      ),
    ).task;
    expect(task).toMatchObject({
      key: "LINK-1",
      title: "Uses project context",
    });

    const listed = JSON.parse(
      stdout(await harness.runCli(["list", "--json"], context)),
    );
    expect(listed.tasks).toEqual([
      expect.objectContaining({ id: task.id, agentsWorking: 0 }),
    ]);

    const missing = await harness.runCli(["create", "--title", "No link"], {
      projectId: "proj_missing",
    });
    expect(missing).toMatchObject({
      exitCode: 1,
      stdout: "",
      stderr:
        "no tracker project is linked to BB project proj_missing; pass --project or link one with bb work-board project update\n",
    });

    await harness.dispose();
  });

  it("returns single-line friendly errors for invalid statuses and unknown keys", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "Errors",
        "--prefix",
        "ERR",
      ]),
    );
    stdout(
      await harness.runCli([
        "create",
        "--project",
        "ERR",
        "--title",
        "Validate errors",
      ]),
    );

    const invalidStatus = await harness.runCli([
      "update",
      "ERR-1",
      "--status",
      "almost-done",
    ]);
    expect(invalidStatus).toMatchObject({ exitCode: 1, stdout: "" });
    expect(invalidStatus.stderr).toContain(
      "Status ID must be lowercase letters, digits or underscores",
    );

    const invalidDueDate = await harness.runCli([
      "update",
      "ERR-1",
      "--due",
      "2026-02-31",
    ]);
    expect(invalidDueDate).toMatchObject({ exitCode: 1, stdout: "" });
    expect(invalidDueDate.stderr).toContain(
      "must be a valid calendar date in YYYY-MM-DD format",
    );
    expect(invalidDueDate.stderr.trimEnd()).not.toContain("\n");

    await expect(harness.runCli(["show", "ERR-404"])).resolves.toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "task not found: ERR-404\n",
    });

    await harness.dispose();
  });

  it("validates combined project and folder updates before mutating", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "Atomic project",
        "--prefix",
        "ATOM",
      ]),
    );
    stdout(
      await harness.runCli(["folder", "create", "--name", "Original folder"]),
    );

    const invalidProjectUpdate = await harness.runCli([
      "project",
      "update",
      "ATOM",
      "--rename-prefix",
      "NEXT",
      "--link-bb-project",
      "not-a-project-id",
    ]);
    expect(invalidProjectUpdate).toMatchObject({ exitCode: 1, stdout: "" });
    expect(
      JSON.parse(
        stdout(await harness.runCli(["project", "show", "ATOM", "--json"])),
      ).project,
    ).toMatchObject({ prefix: "ATOM", linkedBbProjectId: null });

    await expect(
      harness.runCli([
        "folder",
        "update",
        "Original folder",
        "--name",
        "Partially renamed",
        "--parent",
        "Missing parent",
      ]),
    ).resolves.toMatchObject({
      exitCode: 1,
      stderr: "folder not found: Missing parent\n",
    });
    const folders = JSON.parse(
      stdout(await harness.runCli(["folder", "list", "--json"])),
    ).folders;
    expect(folders).toEqual([
      expect.objectContaining({
        name: "Original folder",
        parentFolderId: null,
      }),
    ]);

    await harness.dispose();
  });

  it("deletes a folder by name or id and unfiles its projects and subfolders", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    const parent = JSON.parse(
      stdout(
        await harness.runCli([
          "folder",
          "create",
          "--name",
          "Parent",
          "--json",
        ]),
      ),
    ).folder;
    const child = JSON.parse(
      stdout(
        await harness.runCli([
          "folder",
          "create",
          "--name",
          "Child",
          "--parent",
          "Parent",
          "--json",
        ]),
      ),
    ).folder;
    const project = JSON.parse(
      stdout(
        await harness.runCli([
          "project",
          "create",
          "--name",
          "Filed project",
          "--prefix",
          "FILED",
          "--folder",
          "Parent",
          "--json",
        ]),
      ),
    ).project;
    const task = JSON.parse(
      stdout(
        await harness.runCli([
          "create",
          "--project",
          "FILED",
          "--title",
          "Survives folder delete",
          "--json",
        ]),
      ),
    ).task;

    await expect(
      harness.runCli(["folder", "delete", "Missing"]),
    ).resolves.toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "folder not found: Missing\n",
    });
    await expect(harness.runCli(["folder", "delete"])).resolves.toMatchObject({
      exitCode: 1,
      stdout: "",
    });

    const deleted = JSON.parse(
      stdout(await harness.runCli(["folder", "delete", "parent", "--json"])),
    );
    expect(deleted).toMatchObject({
      deleted: true,
      folder: { id: parent.id, name: "Parent" },
      movedProjectIds: [project.id],
      movedFolderIds: [child.id],
    });

    expect(
      JSON.parse(stdout(await harness.runCli(["folder", "list", "--json"])))
        .folders,
    ).toEqual([
      expect.objectContaining({ id: child.id, parentFolderId: null }),
    ]);
    expect(
      JSON.parse(
        stdout(await harness.runCli(["project", "show", "FILED", "--json"])),
      ).project,
    ).toMatchObject({ id: project.id, folderId: null });
    expect(
      JSON.parse(stdout(await harness.runCli(["show", task.key, "--json"])))
        .task,
    ).toMatchObject({ id: task.id });

    expect(stdout(await harness.runCli(["folder", "delete", child.id]))).toBe(
      "Deleted folder Child",
    );
    await expect(
      harness.runCli(["folder", "delete", child.id]),
    ).resolves.toMatchObject({
      exitCode: 1,
      stderr: `folder not found: ${child.id}\n`,
    });

    await harness.dispose();
  });

  it("fails folder delete when another client removed the folder first", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    const store = createStore(bb);
    const racingStore = {
      ...store,
      tasks: {
        ...store.tasks,
        deleteFolder(id: string) {
          store.tasks.deleteFolder(id);
          return store.tasks.deleteFolder(id);
        },
      },
    };
    registerTasksCli(bb, racingStore, { name: "tasks", version: "test" });
    const folder = store.tasks.createFolder({ name: "Racing" });

    const plain = await harness.runCli(["folder", "delete", "Racing"]);
    expect(plain.exitCode).toBe(1);
    expect(plain.stdout).toBe("");
    expect(plain.stderr).toContain("folder not found: Racing");

    store.tasks.createFolder({ name: "Racing" });
    const asJson = await harness.runCli([
      "folder",
      "delete",
      "Racing",
      "--json",
    ]);
    expect(asJson.exitCode).toBe(1);
    expect(JSON.parse(asJson.stdout)).toEqual({
      ok: false,
      error: {
        code: "folder_not_found",
        message: "folder not found: Racing (it was deleted by another client)",
      },
    });
    expect(asJson.stderr).toContain("folder not found: Racing");
    expect(store.tasks.getFolder(folder.id)).toBeUndefined();

    await harness.dispose();
  });

  it("pause names the linked threads whose turn ends it, reads them without reconciling and survives a failed read", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    const store = createStore(bb);
    let failRead = false;
    const wrapped = { ...store, tasks: { ...store.tasks, listTaskThreads(id: string) { if (failRead) throw new Error("links unavailable"); return store.tasks.listTaskThreads(id); } } };
    registerTasksCli(bb, wrapped, { name: "tasks", version: "test" });
    vi.stubEnv("BB_THREAD_ID", "");
    try {
      await harness.runCli(["project", "create", "--name", "Pause", "--prefix", "PAU"]);
      for (let index = 0; index < 4; index++) await harness.runCli(["create", "--project", "PAU", "--title", `Card ${index + 1}`]);
      const link = (key: string, threadId: string, title: string) => store.tasks.upsertTaskThread({ taskId: store.tasks.getTaskByKey(key)!.id, threadId, title, presetName: "Attached", liveStatus: "working" });
      const rows = () => ["PAU-1", "PAU-2", "PAU-3", "PAU-4"].flatMap((key) => store.tasks.listTaskThreads(store.tasks.getTaskByKey(key)!.id));
      const pause = (key: string, ...extra: string[]) => harness.runCli(["pause", key, "--reason", "waiting", "--for", "2h", ...extra], { threadId: "thr_me" });

      // No linked thread: the text is as before and the JSON lists nothing.
      expect(stdout(await pause("PAU-1"))).toMatch(/^Paused PAU-1 until \S+$/);
      expect(JSON.parse(stdout(await pause("PAU-1", "--json")))).toEqual({ ok: true, until: expect.any(String), endsOnTurnOf: [] });

      // The caller goes first and is marked, the others keep their stored order.
      link("PAU-2", "thr_other", "Other work");
      link("PAU-2", "thr_me", "My work");
      const before = rows();
      expect(stdout(await pause("PAU-2"))).toMatch(/^Paused PAU-2 until \S+\. It also ends when a linked thread starts a turn: thr_me \(you\) "My work", thr_other "Other work"\.$/);
      expect(JSON.parse(stdout(await pause("PAU-2", "--json"))).endsOnTurnOf).toEqual([{ threadId: "thr_me", title: "My work", caller: true }, { threadId: "thr_other", title: "Other work", caller: false }]);
      // Reading the links neither discovers nor reconciles anything.
      expect(rows()).toEqual(before);
      expect(harness.sdk.callsTo("threads.list")).toEqual([]);
      expect(harness.sdk.callsTo("threads.get")).toEqual([]);

      // Only other threads: listed without "(you)".
      link("PAU-3", "thr_other", "Other work");
      const others = stdout(await pause("PAU-3"));
      expect(others).toContain('thr_other "Other work".');
      expect(others).not.toContain("(you)");

      // A failed read never fails the pause: the hint is in the text and the JSON field is absent.
      failRead = true;
      expect(stdout(await pause("PAU-4"))).toMatch(/^Paused PAU-4 until \S+ \(could not list linked threads\)$/);
      expect(JSON.parse(stdout(await pause("PAU-4", "--json")))).toEqual({ ok: true, until: expect.any(String) });
      failRead = false;
      expect(JSON.parse(stdout(await harness.runCli(["pause", "log", "PAU-4", "--json"]))).entries.length).toBeGreaterThan(0);
      expect((await harness.runCli(["pause", "--help"])).stdout).toContain("also ends the pause");
    } finally {
      vi.unstubAllEnvs();
      await harness.dispose();
    }
  });

  it("creates, updates, lists, and deletes delegation presets", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: {
        hosts: {
          list: async () => [
            { id: "host_air", name: "Sawyer Air" },
            { id: "host_box", name: "Build box" },
          ],
        },
      },
    });
    await plugin(bb);

    const created = JSON.parse(
      stdout(
        await harness.runCli([
          "preset",
          "create",
          "--name",
          "CLI worker",
          "--provider",
          "codex",
          "--model",
          "gpt-5.6-sol",
          "--reasoning",
          "high",
          "--service-tier",
          "none",
          "--permission",
          "accept-edits",
          "--environment",
          "worktree",
          "--base-branch",
          "main",
          "--machine",
          "Sawyer Air",
          "--instructions",
          "Start with the failing test.",
          "--json",
        ]),
      ),
    ).preset;
    expect(created).toMatchObject({
      name: "CLI worker",
      providerId: "codex",
      modelId: "gpt-5.6-sol",
      reasoningLevel: "high",
      serviceTier: "none",
      permissionMode: "accept-edits",
      environmentKind: "new-worktree",
      baseBranch: "main",
      machineId: "host_air",
      builtin: false,
    });
    const shown = stdout(
      await harness.runCli(["preset", "show", "CLI worker"]),
    );
    expect(shown).toContain("Environment   worktree");
    expect(shown).toContain("Base branch   main");
    expect(shown).toContain("Machine       host_air");
    expect(shown).toContain("Service tier  none");

    const updated = JSON.parse(
      stdout(
        await harness.runCli([
          "preset",
          "update",
          "CLI worker",
          "--reasoning",
          "ultra",
          "--clear-service-tier",
          "--name",
          "CLI reviewer",
          "--environment",
          "project-default",
          "--json",
        ]),
      ),
    ).preset;
    expect(updated).toMatchObject({
      id: created.id,
      name: "CLI reviewer",
      reasoningLevel: "ultra",
      serviceTier: null,
      environmentKind: "project-default",
      baseBranch: null,
      machineId: null,
    });

    const listTable = stdout(await harness.runCli(["preset", "list"]));
    expect(listTable).toContain("ENVIRONMENT");
    expect(listTable).toContain("BASE BRANCH");
    expect(listTable).toContain("MACHINE");
    expect(listTable).toContain("SERVICE TIER");

    const listed = JSON.parse(
      stdout(await harness.runCli(["preset", "list", "--json"])),
    ).presets;
    expect(listed).toEqual([
      expect.objectContaining({ id: created.id, name: "CLI reviewer" }),
    ]);

    expect(
      JSON.parse(
        stdout(
          await harness.runCli(["preset", "delete", "CLI reviewer", "--json"]),
        ),
      ),
    ).toMatchObject({ deleted: true, preset: { id: created.id } });

    await harness.dispose();
  });

  it("reports friendly preset target validation errors", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    const required = [
      "preset",
      "create",
      "--name",
      "Invalid target",
      "--provider",
      "codex",
      "--model",
      "gpt-5.6-sol",
      "--reasoning",
      "high",
      "--permission",
      "full",
    ];

    const invalidEnvironment = await harness.runCli([
      ...required,
      "--environment",
      "branch",
    ]);
    expect(invalidEnvironment.exitCode).toBe(1);
    expect(invalidEnvironment.stderr).toContain(
      "invalid value 'branch' for --environment. Expected one of: project-default, worktree",
    );
    await expect(
      harness.runCli([...required, "--base-branch", "main"]),
    ).resolves.toMatchObject({
      exitCode: 1,
      stderr: "--base-branch requires --environment worktree\n",
    });
    await expect(
      harness.runCli([...required, "--machine", "missing"]),
    ).resolves.toMatchObject({
      exitCode: 1,
      stderr: "--machine requires --environment worktree\n",
    });

    await harness.dispose();
  });

  it("dispatch --preset parents the new thread to the invoking thread", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: { threads: { spawn: async () => ({ id: "thr_child" }) } },
    });
    await plugin(bb);
    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "Hier",
        "--prefix",
        "HIER",
        "--link-bb-project",
        "proj_bb",
      ]),
    );
    stdout(
      await harness.runCli(["create", "--project", "HIER", "--title", "Child"]),
    );
    stdout(
      await harness.runCli([
        "preset",
        "create",
        "--name",
        "Hier worker",
        "--provider",
        "codex",
        "--model",
        "gpt-5.6-sol",
        "--reasoning",
        "high",
        "--permission",
        "full",
      ]),
    );
    const lead = { threadId: "thr_lead", projectId: "proj_bb" };
    const dispatch = (...extra: string[]) =>
      harness.runCli(["dispatch", "HIER-1", "--preset", "Hier worker", ...extra], lead);

    const previousThreadId = process.env.BB_THREAD_ID;
    delete process.env.BB_THREAD_ID;
    try {
      stdout(await dispatch());
      stdout(await dispatch("--parent-notifications", "stuck"));
      stdout(await dispatch("--no-parent"));
      expect((await dispatch("--no-parent", "--parent-notifications", "off")).exitCode).not.toBe(0);
      // A person without an invoking thread keeps the unparented behaviour.
      stdout(
        await harness.runCli(["dispatch", "HIER-1", "--preset", "Hier worker"]),
      );
    } finally {
      if (previousThreadId !== undefined)
        process.env.BB_THREAD_ID = previousThreadId;
    }

    const calls = harness.sdk
      .callsTo("threads.spawn")
      .map(([args]) => args as Record<string, unknown>);
    expect(calls).toHaveLength(4);
    expect(calls[0]).toMatchObject({ parentThreadId: "thr_lead" });
    expect(calls[0]).not.toHaveProperty("parentNotifications");
    expect(calls[1]).toMatchObject({
      parentThreadId: "thr_lead",
      parentNotifications: "stuck",
    });
    expect(calls[2]).not.toHaveProperty("parentThreadId");
    expect(calls[3]).not.toHaveProperty("parentThreadId");

    await harness.dispose();
  });

  it("self-attaches through BB_THREAD_ID and lists the live thread status", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: {
        threads: {
          get: async () => ({
            id: "thr_cli_self",
            title: "CLI self attach",
            titleFallback: null,
            status: "active",
          }),
          send: async () => undefined,
        },
      },
    });
    await plugin(bb);
    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "Attach",
        "--prefix",
        "ATT",
      ]),
    );
    stdout(
      await harness.runCli([
        "create",
        "--project",
        "ATT",
        "--title",
        "Attach this worker",
      ]),
    );

    const previousThreadId = process.env.BB_THREAD_ID;
    process.env.BB_THREAD_ID = "thr_cli_self";
    try {
      expect(
        JSON.parse(stdout(await harness.runCli(["attach", "ATT-1", "--json"]))),
      ).toMatchObject({ task: { key: "ATT-1" }, threadId: "thr_cli_self" });
    } finally {
      if (previousThreadId === undefined) delete process.env.BB_THREAD_ID;
      else process.env.BB_THREAD_ID = previousThreadId;
    }

    const threads = JSON.parse(
      stdout(await harness.runCli(["threads", "ATT-1", "--json"])),
    );
    expect(threads.taskThreads).toEqual([
      expect.objectContaining({
        threadId: "thr_cli_self",
        liveStatus: "working",
        presetName: "Attached",
      }),
    ]);
    const taskStore = createStore(bb).tasks;
    taskStore.createComment({
      taskId: threads.task.id,
      kind: "agent",
      authorName: "Prior worker",
      threadId: "thr_prior_worker",
      body: "Prior reply from another agent.",
    });

    const notified = JSON.parse(
      stdout(
        await harness.runCli(
          [
            "comment",
            "ATT-1",
            "--body",
            "Include the new edge case.",
            "--author",
            "Custom CLI agent",
            "--notify",
            "--json",
          ],
          { threadId: "thr_cli_sender", projectId: "proj_bb" },
        ),
      ),
    ).comment;
    expect(notified).toMatchObject({
      taskId: threads.task.id,
      kind: "agent",
      authorName: "Custom CLI agent",
      threadId: "thr_cli_sender",
      body: "Include the new edge case.",
      notifiedCount: 1,
    });
    expect(taskStore.getComment(notified.id)).toMatchObject({
      kind: "agent",
      authorName: "Custom CLI agent",
      threadId: "thr_cli_sender",
      notifiedCount: 1,
    });
    expect(harness.sdk.callsTo("threads.send")).toEqual([
      [
        expect.objectContaining({
          threadId: "thr_prior_worker",
          mode: "steer-if-active",
        }),
      ],
    ]);

    await harness.dispose();
  });

  it("detaches a thread with `bb work-board detach` and lists live threads first", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            title: `Worker ${threadId}`,
            titleFallback: null,
            status: threadId === "thr_dead_worker" ? "error" : "idle",
          }),
          send: async () => undefined,
        },
      },
    });
    await plugin(bb);
    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "Detach",
        "--prefix",
        "DET",
      ]),
    );
    stdout(
      await harness.runCli(["create", "--project", "DET", "--title", "Work"]),
    );

    expect(stdout(await harness.runCli(["--help"]))).toContain(
      "bb work-board detach               Detach an agent thread from a task",
    );

    stdout(
      await harness.runCli(["attach", "DET-1", "--thread", "thr_dead_worker"]),
    );
    stdout(
      await harness.runCli(["attach", "DET-1", "--thread", "thr_live_worker"]),
    );
    const listed = JSON.parse(
      stdout(await harness.runCli(["threads", "DET-1", "--json"])),
    );
    expect(
      listed.taskThreads.map((thread: { threadId: string }) => thread.threadId),
    ).toEqual(["thr_live_worker", "thr_dead_worker"]);

    expect(
      stdout(
        await harness.runCli([
          "detach",
          "DET-1",
          "--thread",
          "thr_dead_worker",
        ]),
      ),
    ).toBe("Detached thr_dead_worker from DET-1");
    await expect(
      harness.runCli(["detach", "DET-1", "--thread", "thr_dead_worker"]),
    ).resolves.toMatchObject({
      exitCode: 1,
      stderr: "Thread thr_dead_worker is not attached to DET-1\n",
    });

    const previousThreadId = process.env.BB_THREAD_ID;
    process.env.BB_THREAD_ID = "thr_live_worker";
    try {
      expect(
        JSON.parse(stdout(await harness.runCli(["detach", "DET-1", "--json"]))),
      ).toMatchObject({ task: { key: "DET-1" }, threadId: "thr_live_worker" });
      delete process.env.BB_THREAD_ID;
      await expect(harness.runCli(["detach", "DET-1"])).resolves.toMatchObject({
        exitCode: 1,
        stderr: "missing --thread and BB_THREAD_ID is not set\n",
      });
    } finally {
      if (previousThreadId === undefined) delete process.env.BB_THREAD_ID;
      else process.env.BB_THREAD_ID = previousThreadId;
    }
    expect(
      JSON.parse(stdout(await harness.runCli(["threads", "DET-1", "--json"])))
        .taskThreads,
    ).toEqual([]);

    await harness.dispose();
  });

  it("creates a task with --attach files after validating every source path", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bb-work-board-cli-"));
    const notesPath = join(directory, "notes.txt");
    const pngPath = join(directory, "pixel.png");
    await writeFile(notesPath, "attach me at create\n", "utf8");
    await writeFile(
      pngPath,
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: { files: localFilesSdk() },
    });
    await plugin(bb);

    try {
      stdout(
        await harness.runCli([
          "project",
          "create",
          "--name",
          "Attach",
          "--prefix",
          "ATT",
        ]),
      );

      const missing = await harness.runCli([
        "create",
        "--project",
        "att",
        "--title",
        "Broken attach",
        "--attach",
        join(directory, "missing.bin"),
      ]);
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toContain("attachment source is not a file");

      const hugePath = join(directory, "huge.bin");
      await writeFile(hugePath, "");
      await truncate(hugePath, 25 * 1024 * 1024 + 1);
      const oversized = await harness.runCli([
        "create",
        "--project",
        "att",
        "--title",
        "Oversized attach",
        "--attach",
        hugePath,
      ]);
      expect(oversized.exitCode).toBe(1);
      expect(oversized.stderr).toContain("exceeds the 25 MB limit");

      expect(
        JSON.parse(
          stdout(await harness.runCli(["list", "--project", "att", "--json"])),
        ).tasks,
      ).toEqual([]);

      const created = JSON.parse(
        stdout(
          await harness.runCli([
            "create",
            "--project",
            "att",
            "--title",
            "Starts with files",
            "--attach",
            notesPath,
            "--attach",
            pngPath,
            "--json",
          ]),
        ),
      );
      expect(created.task).toMatchObject({ key: "ATT-1" });
      expect(created.failedAttachments).toEqual([]);
      expect(created.attachments).toEqual([
        expect.objectContaining({
          taskId: created.task.id,
          commentId: null,
          fileName: "notes.txt",
          isImage: false,
        }),
        expect.objectContaining({
          taskId: created.task.id,
          commentId: null,
          fileName: "pixel.png",
          mime: "image/png",
          isImage: true,
        }),
      ]);

      const outputPath = join(directory, "roundtrip.txt");
      stdout(
        await harness.runCli([
          "attachment",
          "get",
          created.attachments[0].id,
          "--out",
          outputPath,
        ]),
      );
      expect(await readFile(outputPath, "utf8")).toBe("attach me at create\n");
    } finally {
      await rm(directory, { recursive: true, force: true });
      await harness.dispose();
    }
  });

  it("attempts every --attach file after create and reports failures truthfully", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bb-work-board-cli-"));
    const firstPath = join(directory, "first.txt");
    const boomPath = join(directory, "boom.bin");
    const lastPath = join(directory, "last.txt");
    await writeFile(firstPath, "first", "utf8");
    await writeFile(boomPath, "will fail at blob write", "utf8");
    await writeFile(lastPath, "last", "utf8");
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: { files: localFilesSdk() },
    });
    await plugin(bb);

    try {
      stdout(
        await harness.runCli([
          "project",
          "create",
          "--name",
          "Mixed",
          "--prefix",
          "MIX",
        ]),
      );

      const mixed = await harness.runCli([
        "create",
        "--project",
        "mix",
        "--title",
        "Mixed outcome",
        "--attach",
        firstPath,
        "--attach",
        boomPath,
        "--attach",
        lastPath,
        "--json",
      ]);
      expect(mixed.exitCode).toBe(1);
      expect(mixed.stderr).toContain("1 of 3 attachments failed");
      const payload = JSON.parse(mixed.stdout);
      expect(payload.task).toMatchObject({ key: "MIX-1" });
      expect(
        payload.attachments.map(
          (attachment: { fileName: string }) => attachment.fileName,
        ),
      ).toEqual(["first.txt", "last.txt"]);
      expect(payload.failedAttachments).toEqual([
        { path: boomPath, error: "simulated blob write failure" },
      ]);
      const listed = JSON.parse(
        stdout(await harness.runCli(["attachment", "list", "MIX-1", "--json"])),
      );
      expect(listed.attachments).toHaveLength(2);

      const human = await harness.runCli([
        "create",
        "--project",
        "mix",
        "--title",
        "Mixed outcome again",
        "--attach",
        firstPath,
        "--attach",
        boomPath,
      ]);
      expect(human.exitCode).toBe(1);
      expect(human.stdout).toContain("Created MIX-2");
      expect(human.stdout).toContain("Attached first.txt");
      expect(human.stdout).toContain(
        `Failed to attach ${boomPath}: simulated blob write failure`,
      );
      expect(human.stdout).toContain(
        `Retry with: bb work-board attachment add MIX-2 --file ${boomPath}`,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
      await harness.dispose();
    }
  });

  it("shows attached-thread pull requests in show output and JSON", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            title: `Worker ${threadId}`,
            titleFallback: null,
            status: "active",
            environmentId:
              threadId === "thr_pr_worker"
                ? "env_pr"
                : threadId === "thr_absent_pr"
                  ? "env_absent"
                  : null,
          }),
        },
        plugins: prStatusPlugin(async ({ environmentId }: { environmentId: string }) =>
            environmentId === "env_absent"
              ? { outcome: "absent" }
              : {
                  outcome: "available",
                  pullRequest: {
                    number: 12,
                    title: "BB-15 Show PRs in tasks",
                    state: "draft",
                    url: "https://github.com/acme/bb/pull/12",
                    baseRefName: "main",
                    headRefName: "bb/bb-15",
                    updatedAt: "2026-07-16T10:00:00.000Z",
                    checks: {
                      state: "pending",
                      totalCount: 1,
                      passedCount: 0,
                      failedCount: 0,
                      pendingCount: 1,
                    },
                    review: { state: "none", reviewRequestCount: 0 },
                    mergeability: {
                      state: "draft",
                      mergeStateStatus: null,
                      mergeable: null,
                    },
                    attention: "draft",
                  },
                }),
      },
    });
    await plugin(bb);
    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "PRs",
        "--prefix",
        "PRS",
      ]),
    );
    stdout(
      await harness.runCli([
        "create",
        "--project",
        "PRS",
        "--title",
        "Ship the pill",
      ]),
    );
    stdout(
      await harness.runCli(["attach", "PRS-1", "--thread", "thr_pr_worker"]),
    );
    stdout(
      await harness.runCli(["attach", "PRS-1", "--thread", "thr_no_env_00"]),
    );
    stdout(
      await harness.runCli(["attach", "PRS-1", "--thread", "thr_absent_pr"]),
    );

    const shown = stdout(await harness.runCli(["show", "PRS-1"]));
    expect(shown).toContain("Pull requests");
    expect(shown).toContain("#12  draft  BB-15 Show PRs in tasks");
    expect(shown).toContain("https://github.com/acme/bb/pull/12");
    expect(shown).not.toContain("PR lookup unavailable");

    const payload = JSON.parse(
      stdout(await harness.runCli(["show", "PRS-1", "--json"])),
    );
    expect(payload.pullRequests).toEqual([
      {
        url: "https://github.com/acme/bb/pull/12",
        number: 12,
        title: "BB-15 Show PRs in tasks",
        state: "draft",
        updatedAt: "2026-07-16T10:00:00.000Z",
        threadIds: ["thr_pr_worker"],
      },
    ]);
    expect(payload.pullRequestUnavailableThreadIds).toEqual([]);

    await harness.dispose();
  });

  it("flags threads whose PR lookup failed in show output", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            title: `Worker ${threadId}`,
            titleFallback: null,
            status: "active",
            environmentId: "env_down",
          }),
        },
        plugins: prStatusPlugin(async () => ({
            outcome: "unavailable",
            message: "gh pr view failed: authentication required",
          })),
      },
    });
    await plugin(bb);
    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "PRs",
        "--prefix",
        "PRS",
      ]),
    );
    stdout(
      await harness.runCli([
        "create",
        "--project",
        "PRS",
        "--title",
        "Ship the pill",
      ]),
    );
    stdout(
      await harness.runCli(["attach", "PRS-1", "--thread", "thr_down_0000"]),
    );

    const shown = stdout(await harness.runCli(["show", "PRS-1"]));
    expect(shown).toContain("PR lookup unavailable for: thr_down_0000");

    await harness.dispose();
  });

  it("adds and downloads an attachment with an exact file round-trip", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bb-work-board-cli-"));
    const inputPath = join(directory, "input.txt");
    const pngPath = join(directory, "pixel.png");
    const outputPath = join(directory, "nested", "output.txt");
    await writeFile(inputPath, "attachment bytes from CLI\n", "utf8");
    await writeFile(
      pngPath,
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: { files: localFilesSdk() },
    });
    await plugin(bb);

    try {
      stdout(
        await harness.runCli([
          "project",
          "create",
          "--name",
          "Files",
          "--prefix",
          "FILE",
        ]),
      );
      stdout(
        await harness.runCli([
          "create",
          "--project",
          "FILE",
          "--title",
          "Round-trip a file",
        ]),
      );

      const attachment = JSON.parse(
        stdout(
          await harness.runCli([
            "attachment",
            "add",
            "FILE-1",
            "--file",
            inputPath,
            "--name",
            "renamed.txt",
            "--json",
          ]),
        ),
      ).attachment;
      expect(attachment).toMatchObject({
        fileName: "renamed.txt",
        mime: "application/octet-stream",
        sizeBytes: 26,
        isImage: false,
      });

      const signalsBeforePng = harness.realtimeSignals.length;
      const pngAttachment = JSON.parse(
        stdout(
          await harness.runCli([
            "attachment",
            "add",
            "FILE-1",
            "--file",
            pngPath,
            "--json",
          ]),
        ),
      ).attachment;
      expect(pngAttachment).toMatchObject({
        fileName: "pixel.png",
        mime: "image/png",
        sizeBytes: 8,
        isImage: true,
      });
      expect(harness.realtimeSignals.slice(signalsBeforePng)).toEqual([
        {
          channel: "tasks:changed",
          payload: {
            taskId: pngAttachment.taskId,
            projectId: expect.any(String),
          },
        },
      ]);

      stdout(
        await harness.runCli([
          "update",
          "FILE-1",
          "--description",
          `![pixel](/api/v1/plugins/work-board/http/attachments/download?attachmentId=${pngAttachment.id})`,
        ]),
      );
      const signalsBeforeReferencedRemove = harness.realtimeSignals.length;
      const referencedRemove = await harness.runCli([
        "attachment",
        "remove",
        pngAttachment.id,
      ]);
      expect(referencedRemove.exitCode).toBe(1);
      expect(referencedRemove.stderr).toContain(
        "is used in the task description",
      );
      expect(harness.realtimeSignals).toHaveLength(
        signalsBeforeReferencedRemove,
      );

      const listed = JSON.parse(
        stdout(
          await harness.runCli(["attachment", "list", "FILE-1", "--json"]),
        ),
      );
      expect(listed.attachments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: attachment.id }),
          expect.objectContaining({ id: pngAttachment.id }),
        ]),
      );

      const comment = JSON.parse(
        stdout(
          await harness.runCli([
            "comment",
            "FILE-1",
            "--body",
            "Attach the source to this comment.",
            "--json",
          ]),
        ),
      ).comment;
      const commentAttachment = JSON.parse(
        stdout(
          await harness.runCli([
            "attachment",
            "add",
            comment.id,
            "--file",
            inputPath,
            "--json",
          ]),
        ),
      ).attachment;
      expect(commentAttachment).toMatchObject({
        taskId: null,
        commentId: comment.id,
      });
      const listedWithCommentAttachment = JSON.parse(
        stdout(
          await harness.runCli(["attachment", "list", "FILE-1", "--json"]),
        ),
      );
      expect(listedWithCommentAttachment.attachments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: attachment.id }),
          expect.objectContaining({ id: commentAttachment.id }),
        ]),
      );

      stdout(
        await harness.runCli([
          "attachment",
          "get",
          attachment.id,
          "--out",
          outputPath,
        ]),
      );
      expect(await readFile(outputPath, "utf8")).toBe(
        "attachment bytes from CLI\n",
      );

      const removed = JSON.parse(
        stdout(
          await harness.runCli([
            "attachment",
            "remove",
            attachment.id,
            "--json",
          ]),
        ),
      );
      expect(removed).toMatchObject({
        deleted: true,
        attachment: { id: attachment.id },
      });
      const afterRemove = JSON.parse(
        stdout(
          await harness.runCli(["attachment", "list", "FILE-1", "--json"]),
        ),
      );
      expect(
        afterRemove.attachments.map((entry: { id: string }) => entry.id),
      ).not.toContain(attachment.id);

      const removeMissing = await harness.runCli([
        "attachment",
        "remove",
        attachment.id,
      ]);
      expect(removeMissing.exitCode).toBe(1);
      expect(removeMissing.stderr).toContain("attachment not found");

      const removedReferenced = JSON.parse(
        stdout(
          await harness.runCli([
            "attachment",
            "remove",
            pngAttachment.id,
            "--remove-references",
            "--json",
          ]),
        ),
      );
      expect(removedReferenced).toMatchObject({
        deleted: true,
        attachment: { id: pngAttachment.id },
      });
      const shownAfterReferencedRemove = JSON.parse(
        stdout(await harness.runCli(["show", "FILE-1", "--json"])),
      );
      expect(shownAfterReferencedRemove.task.description).not.toContain(
        pngAttachment.id,
      );
    } finally {
      await harness.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("routes file flags to the invoking thread's machine and honors --machine", async () => {
    const remoteDir = resolve("/remote");
    const remoteFiles = new Map<string, Buffer>([
      [
        join(remoteDir, "notes.md"),
        Buffer.from("remote description\n", "utf8"),
      ],
      [
        join(remoteDir, "shot.png"),
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ],
    ]);
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({ id: threadId, environmentId: "env-remote" }),
        },
        environments: {
          get: async () => ({ hostId: "machine-remote" }),
        },
        hosts: {
          list: async () => [{ id: "machine-remote", name: "Remote Laptop" }],
        },
        files: {
          read: async ({ path }: { path: string }) => {
            const contents = remoteFiles.get(path);
            if (!contents) throw new Error(`Path does not exist: ${path}`);
            const contentEncoding = isUtf8(contents) ? "utf8" : "base64";
            return {
              path,
              content: contents.toString(contentEncoding),
              contentEncoding,
              sizeBytes: contents.byteLength,
            };
          },
          write: async ({
            path,
            content,
            contentEncoding,
          }: {
            path: string;
            content: string;
            contentEncoding?: "utf8" | "base64";
          }) => {
            remoteFiles.set(path, Buffer.from(content, contentEncoding));
            return { outcome: "written", path };
          },
        },
      },
    });
    await plugin(bb);
    const threadCtx = { threadId: "thr_remote_worker", cwd: remoteDir };

    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "Remote",
        "--prefix",
        "REM",
      ]),
    );
    const created = JSON.parse(
      stdout(
        await harness.runCli(
          [
            "create",
            "--project",
            "REM",
            "--title",
            "Remote files",
            "--description-file",
            "notes.md",
            "--attach",
            "shot.png",
            "--json",
          ],
          threadCtx,
        ),
      ),
    );
    expect(created.task).toMatchObject({
      key: "REM-1",
      description: "remote description\n",
    });
    expect(created.attachments).toEqual([
      expect.objectContaining({ fileName: "shot.png", mime: "image/png" }),
    ]);
    for (const [args] of harness.sdk.callsTo("files.read")) {
      expect(args).toMatchObject({ hostId: "machine-remote" });
    }

    stdout(
      await harness.runCli(
        [
          "attachment",
          "get",
          created.attachments[0].id,
          "--out",
          "fetched/shot.png",
        ],
        threadCtx,
      ),
    );
    expect(harness.sdk.callsTo("files.write")).toEqual([
      [
        expect.objectContaining({
          hostId: "machine-remote",
          path: join(remoteDir, "fetched", "shot.png"),
          contentEncoding: "base64",
          createParents: true,
        }),
      ],
    ]);
    expect(remoteFiles.get(join(remoteDir, "fetched", "shot.png"))).toEqual(
      remoteFiles.get(join(remoteDir, "shot.png")),
    );

    stdout(
      await harness.runCli([
        "attachment",
        "add",
        "REM-1",
        "--file",
        join(remoteDir, "notes.md"),
        "--machine",
        "Remote Laptop",
      ]),
    );
    const lastRead = harness.sdk.callsTo("files.read").at(-1)!;
    expect(lastRead[0]).toMatchObject({
      hostId: "machine-remote",
      path: join(remoteDir, "notes.md"),
    });

    await harness.dispose();
  });

  it("returns a friendly dispatch error when the task project is not linked", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "Unlinked CLI",
        "--prefix",
        "UNL",
      ]),
    );
    stdout(
      await harness.runCli([
        "create",
        "--project",
        "UNL",
        "--title",
        "Cannot dispatch yet",
      ]),
    );
    stdout(
      await harness.runCli([
        "preset",
        "create",
        "--name",
        "CLI worker",
        "--provider",
        "codex",
        "--model",
        "gpt-5.6-sol",
        "--reasoning",
        "high",
        "--permission",
        "full",
      ]),
    );

    const result = await harness.runCli([
      "dispatch",
      "UNL-1",
      "--preset",
      "CLI worker",
    ]);
    expect(result).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: 'Task project "Unlinked CLI" is not linked to a bb project\n',
    });
    const aliased = await harness.runCli([
      "delegate",
      "UNL-1",
      "--preset",
      "CLI worker",
    ]);
    expect(aliased.stderr).toBe(
      'Task project "Unlinked CLI" is not linked to a bb project\n',
    );
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([]);

    await harness.dispose();
  });

  it("prints help at every level and never runs a command for it", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);

    const top = await harness.runCli(["--help"]);
    expect(top).toMatchObject({ exitCode: 0, stderr: "" });
    expect(top.stdout).toContain("bb work-board list                 List and filter");

    const statusHelp = stdout(await harness.runCli(["status", "--help"]));
    expect(statusHelp).toContain("Plugin health only");
    expect(statusHelp).toContain("bb work-board list --status <status>");

    const listHelp = stdout(await harness.runCli(["list", "-h"]));
    expect(listHelp).toContain("--limit <1-500>");
    expect(listHelp).toContain("default: 100");
    expect(listHelp).toContain(
      "--status <status-id>",
    );

    const createHelp = stdout(await harness.runCli(["create", "--help"]));
    expect(createHelp).toContain("--title <value>");
    expect(createHelp).toContain("required");
    expect(createHelp).toContain("--description-file <path>");
    expect(createHelp).toContain("At most one of:");

    for (const command of ["add", "update"]) {
      const questionHelp = stdout(await harness.runCli(["question", command, "--help"]));
      expect(questionHelp).toContain("--smoke <value>");
      expect(questionHelp).toContain("Optionally record what you ran and observed");
    }

    const groupHelp = stdout(await harness.runCli(["preset", "--help"]));
    expect(groupHelp).toContain("bb work-board preset list");
    expect(groupHelp).toContain("bb work-board preset delete");

    for (const group of [
      "project",
      "folder",
      "label",
      "attachment",
      "preset",
    ]) {
      const help = await harness.runCli([group, "--help"]);
      expect(help.exitCode, group).toBe(0);
      expect(help.stdout, group).toContain(`bb work-board ${group} `);
    }

    const bareGroup = await harness.runCli(["preset"]);
    expect(bareGroup.exitCode).toBe(1);
    expect(bareGroup.stdout).toContain("bb work-board preset show");

    const unknownSubcommand = await harness.runCli(["preset", "bogus"]);
    expect(unknownSubcommand.exitCode).toBe(1);
    expect(unknownSubcommand.stderr).toContain("unknown command: preset bogus");

    expect(
      JSON.parse(stdout(await harness.runCli(["preset", "list", "--json"])))
        .presets,
    ).toEqual([]);

    await harness.dispose();
  });

  it("rejects unknown flags and stray arguments instead of ignoring them", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "Strict",
        "--prefix",
        "STR",
      ]),
    );

    const unknownOption = await harness.runCli(["list", "--lim", "5"]);
    expect(unknownOption).toMatchObject({ exitCode: 1, stdout: "" });
    expect(unknownOption.stderr).toContain("unknown option '--lim'");
    expect(unknownOption.stderr).toContain("(Did you mean --limit?)");
    expect(unknownOption.stderr).toContain("Usage:\n  bb work-board list");

    const strayTitle = await harness.runCli([
      "create",
      "--project",
      "STR",
      "Ship the strict parser",
    ]);
    expect(strayTitle).toMatchObject({ exitCode: 1, stdout: "" });
    expect(strayTitle.stderr).toContain(
      "unexpected argument 'Ship the strict parser'",
    );
    expect(strayTitle.stderr).toContain(
      "the task title belongs in --title <title>.",
    );
    expect(
      JSON.parse(stdout(await harness.runCli(["list", "--json"]))).tasks,
    ).toEqual([]);

    const unknownCommand = await harness.runCli(["lst"]);
    expect(unknownCommand.exitCode).toBe(1);
    expect(unknownCommand.stderr).toContain("unknown command 'lst'");
    expect(unknownCommand.stderr).toContain("Did you mean list?");

    await harness.dispose();
  });

  it("reports every missing required value at once, in JSON when asked", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);

    const missing = await harness.runCli(["preset", "create"]);
    expect(missing).toMatchObject({ exitCode: 1, stdout: "" });
    expect(missing.stderr).toContain(
      "missing required options: --name, --provider, --model, --reasoning, --permission",
    );

    const envelope = await harness.runCli(["preset", "create", "--json"]);
    expect(envelope.exitCode).toBe(1);
    expect(JSON.parse(envelope.stdout)).toMatchObject({
      ok: false,
      error: {
        code: "missing_required",
        message: expect.stringContaining("--name, --provider"),
      },
    });
    expect(envelope.stderr).toContain("missing required options:");

    const missingKey = await harness.runCli(["attach"]);
    expect(missingKey.exitCode).toBe(1);
    expect(missingKey.stderr).toContain(
      "missing required arguments: <key-or-id>",
    );
    expect(missingKey.stderr).toContain(
      "Usage:\n  bb work-board attach <key-or-id>",
    );
    expect(missingKey.stderr).not.toContain("bb work-board project create");

    await harness.dispose();
  });

  it("answers `bb work-board get` and points --project at tracker projects", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "Linked",
        "--prefix",
        "LINK",
        "--link-bb-project",
        "proj_linked",
      ]),
    );
    const task = JSON.parse(
      stdout(
        await harness.runCli([
          "create",
          "--project",
          "LINK",
          "--title",
          "Addressed by key",
          "--json",
        ]),
      ),
    ).task;

    expect(
      JSON.parse(stdout(await harness.runCli(["get", "link-1", "--json"])))
        .task,
    ).toMatchObject({ id: task.id, key: "LINK-1" });

    const unknownBbProject = await harness.runCli([
      "list",
      "--project",
      "proj_unknown",
    ]);
    expect(unknownBbProject.exitCode).toBe(1);
    expect(unknownBbProject.stderr).toContain(
      "project not found: proj_unknown",
    );
    expect(unknownBbProject.stderr).toContain("is a bb project id");
    expect(unknownBbProject.stderr).toContain("bb work-board project list");

    const linkedBbProject = await harness.runCli([
      "list",
      "--project",
      "proj_linked",
      "--json",
    ]);
    expect(linkedBbProject.exitCode).toBe(1);
    expect(JSON.parse(linkedBbProject.stdout)).toMatchObject({
      ok: false,
      error: {
        code: "project_not_found",
        hint: "proj_linked is a bb project id; its tracker project is LINK — re-run with --project LINK",
      },
    });

    const missingProject = await harness.runCli(["label", "list"], {
      projectId: "proj_linked",
    });
    expect(missingProject.exitCode).toBe(1);
    expect(missingProject.stderr).toContain(
      "missing required option --project",
    );
    expect(missingProject.stderr).toContain("re-run with --project LINK");

    await harness.dispose();
  });
});

describe("excluded task statuses", () => {
  it("subtracts validated exclusions from all statuses or an explicit selection", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    try {
      await plugin(bb);
      const store = createStore(bb);
      const project = store.tasks.createProject({
        name: "Exclusions",
        prefix: "EXC",
        color: "blue",
      });
      const statuses = [
        "backlog",
        "todo",
        "in_progress",
        "in_review",
        "done",
        "canceled",
      ] as const;
      for (const status of statuses)
        store.tasks.createTask({
          projectId: project.id,
          title: status,
          status,
        });
      const cases: Array<[string[], string[]]> = [
        [["--exclude-status", "done"], statuses.filter((s) => s !== "done")],
        [
          ["--exclude-status", "done,canceled"],
          statuses.filter((s) => s !== "done" && s !== "canceled"),
        ],
        [
          ["--exclude-status", "done", "--exclude-status", "canceled"],
          statuses.filter((s) => s !== "done" && s !== "canceled"),
        ],
        [["--status", "todo,done", "--exclude-status", "done"], ["todo"]],
        [["--status", "done", "--exclude-status", "done"], []],
        [["--exclude-status", statuses.join(",")], []],
      ];
      for (const [args, expected] of cases) {
        const page = JSON.parse(
          stdout(
            await harness.runCli([
              "list",
              "--project",
              "EXC",
              ...args,
              "--json",
            ]),
          ),
        );
        expect(
          page.tasks.map((task: { status: string }) => task.status).sort(),
        ).toEqual([...expected].sort());
        expect(page.nextCursor).toBeNull();
      }
      const invalid = await harness.runCli([
        "list",
        "--exclude-status",
        "not-a-status",
        "--json",
      ]);
      expect(invalid.exitCode).not.toBe(0);
      expect(JSON.parse(invalid.stdout)).toMatchObject({
        ok: false,
        error: { code: "invalid_value" },
      });
    } finally {
      await harness.dispose();
    }
  });

  it("paginates the filtered result and rejects cursors with changed effective exclusions", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    try {
      await plugin(bb);
      const store = createStore(bb);
      const project = store.tasks.createProject({
        name: "Pages",
        prefix: "XP",
        color: "blue",
      });
      for (let index = 0; index < 6; index++)
        store.tasks.createTask({
          projectId: project.id,
          title: `Task ${index}`,
          status: index % 2 === 0 ? "done" : "todo",
        });
      const args = [
        "list",
        "--project",
        "XP",
        "--exclude-status",
        "done",
        "--limit",
        "2",
        "--json",
      ];
      const first = JSON.parse(stdout(await harness.runCli(args)));
      expect(first.tasks).toHaveLength(2);
      expect(
        first.tasks.every((task: { status: string }) => task.status === "todo"),
      ).toBe(true);
      expect(first.nextCursor).toBeTypeOf("string");
      const second = JSON.parse(
        stdout(await harness.runCli([...args, "--cursor", first.nextCursor])),
      );
      expect(second.tasks).toHaveLength(1);
      expect(second.tasks[0].status).toBe("todo");
      expect(second.nextCursor).toBeNull();
      expect(
        new Set(
          [...first.tasks, ...second.tasks].map(
            (task: { id: string }) => task.id,
          ),
        ).size,
      ).toBe(3);
      const changed = await harness.runCli([
        "list",
        "--project",
        "XP",
        "--exclude-status",
        "todo",
        "--cursor",
        first.nextCursor,
        "--json",
      ]);
      expect(changed.exitCode).not.toBe(0);
      expect(JSON.parse(changed.stdout).error.message).toContain(
        "current filters",
      );
    } finally {
      await harness.dispose();
    }
  });
});

describe("sequence claims", () => {
  it("allocates and releases values through the CLI", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    await plugin(bb);
    stdout(await harness.runCli(["project", "create", "--name", "Sequence", "--prefix", "SEQ"]));
    stdout(await harness.runCli(["create", "--project", "SEQ", "--title", "One"]));
    stdout(await harness.runCli(["create", "--project", "SEQ", "--title", "Two"]));
    stdout(await harness.runCli(["seq", "create", "registry", "--project", "SEQ", "--next", "234", "--format", "1.{n}"]));
    const claim = (task: string, ...extra: string[]) => harness.runCli(["claim", "registry", "--project", "SEQ", "--task", task, ...extra]);
    const [first, second] = await Promise.all([claim("SEQ-1"), claim("SEQ-2")]);
    expect([stdout(first), stdout(second)].sort()).toEqual(["1.234", "1.235"]);
    expect(stdout(await claim("SEQ-1"))).toBe(stdout(first));
    expect(stdout(await claim("SEQ-1", "--another"))).toBe("1.236");
    expect((await harness.runCli(["seq", "set-next", "registry", "--project", "SEQ", "--next", "236"])).exitCode).toBe(1);
    const secret = `ghp_${"a".repeat(36)}`;
    expect((await harness.runCli(["claim", "release", "registry", "234", "--project", "SEQ", "--reason", secret])).exitCode).toBe(1);
    stdout(await harness.runCli(["claim", "release", "registry", "234", "--project", "SEQ", "--reason", "unused"]));
    expect(stdout(await claim("SEQ-2", "--another"))).toBe("1.237");
    const shown = JSON.parse(stdout(await harness.runCli(["seq", "show", "registry", "--project", "SEQ", "--json"])));
    expect(shown.claims).toHaveLength(4);
    expect(shown.claims.at(-1)).toMatchObject({ state: "released", reason: "unused" });
    expect((await harness.runCli(["seq", "create", "bad", "--project", "SEQ", "--next", "0", "--format", "{n}-{n}"])).exitCode).toBe(1);
    await harness.dispose();
  });
});
