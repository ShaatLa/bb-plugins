import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { isUtf8 } from "node:buffer";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { exportProject, importProject, readProjectArchive } from "../archive";
import plugin from "../server";
import { createStore } from "../api";
import { deleteAttachmentById } from "../attachments";
import { attachmentDownloadUrl } from "../shared/attachments";

const directories: string[] = [];
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const owner = { kind: "person", threadId: null, name: "Owner" };
const AGENT = "thr_example";

const filesSdk = {
  mkdir: async ({ path }: { path: string }) => { await mkdir(path, { recursive: true }); return {}; },
  write: async ({ path, content, contentEncoding }: { path: string; content: string; contentEncoding?: "utf8" | "base64" }) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, Buffer.from(content, contentEncoding ?? "utf8"));
    return { outcome: "written" };
  },
  read: async ({ path }: { path: string }) => {
    const bytes = await readFile(path);
    const contentEncoding = isUtf8(bytes) ? "utf8" : "base64";
    return { path, content: bytes.toString(contentEncoding), contentEncoding, sizeBytes: (await stat(path)).size };
  },
  move: async ({ sourcePath, destinationPath }: { sourcePath: string; destinationPath: string }) => { await rename(sourcePath, destinationPath); return {}; },
  remove: async ({ path }: { path: string }) => { await rm(path, { recursive: true, force: true }); return {}; },
  listPaths: async ({ path }: { path: string }) => ({ paths: (await readdir(path, { recursive: true })).map((entry) => ({ path: entry, kind: "file" })), truncated: false }),
};

async function setup() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-10T10:00:00.000Z"));
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { files: filesSdk as never, threads: { get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }) } } });
  disposers.push(() => harness.dispose());
  await plugin(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  bb.storage.database().prepare("UPDATE projects SET planning = 'optional'").run();
  await harness.runCli(["create", "--project", "EXA", "--title", "Planned work", "--description", "First"]);
  const ok = async (args: string[], threadId?: string) => {
    const result = await harness.runCli(args, threadId ? { threadId } : undefined);
    expect(result, result.stderr).toMatchObject({ exitCode: 0, stderr: "" });
    return result.stdout;
  };
  const call = async (method: string, input: Record<string, unknown>) => {
    const result = await harness.callRpc(method as never, input as never) as any;
    expect(result).not.toMatchObject({ ok: false });
    return result;
  };
  const show = async () => JSON.parse(await ok(["show", "EXA-1", "--json"]));
  const taskId: string = (await show()).task.id;
  const later = (minutes: number) => vi.setSystemTime(new Date(Date.now() + minutes * 60_000));
  const edit = async (text: string) => { later(1); await ok(["update", "EXA-1", "--description", text], AGENT); };
  const move = (status: string) => ok(["update", "EXA-1", "--status", status]);
  const draft = () => ok(["plan", "set", "EXA-1", "--body", "# Plan\n\nDo it.\n", "--base-version", "0", "--summary", "Initial"], AGENT);
  const ownerState = async (state: "approved" | "changes_requested") => { later(1); await call("setTaskPlanState", { taskId, state, author: owner }); };
  const stored = () => bb.storage.database().prepare("SELECT description_edited_at AS at, description_edited_by AS by FROM tasks WHERE id=?").get(taskId);
  const advisory = async () => {
    const json = await show();
    const text = await ok(["show", "EXA-1"]);
    const line = text.split("\n").find((entry) => entry.includes("description edited after plan approval"));
    expect(Boolean(line)).toBe("descriptionChangedAfterApproval" in json);
    return { json: json.descriptionChangedAfterApproval, line };
  };
  return { bb, harness, ok, call, show, taskId, later, edit, move, draft, ownerState, stored, advisory };
}

async function temporary() {
  const root = await mkdtemp(join(tmpdir(), "description-edit-"));
  directories.push(root);
  return root;
}

describe("description edited after plan approval", () => {
  it("shows the author, time and approved version in show and show --json", async () => {
    const { draft, ownerState, move, edit, advisory } = await setup();
    await draft();
    await ownerState("approved");
    await move("in_progress");
    expect((await advisory()).line).toBeUndefined();

    await edit("Second");
    const { json, line } = await advisory();
    expect(json).toEqual({ approvedVersion: 1, editedBy: `agent (${AGENT})`, editedAt: new Date().toISOString() });
    expect(line).toContain(`description edited after plan approval v1 · agent (${AGENT}) · ${new Date().toISOString()}`);
  });

  it("attributes an editor edit to its default author and keeps it over writes that change no text or have no author", async () => {
    const { bb, draft, ownerState, move, call, later, ok, taskId, advisory, stored } = await setup();
    await draft();
    await ownerState("approved");
    await move("in_progress");
    later(1);
    const store = createStore(bb);
    const attachment = store.tasks.createAttachment({ taskId, fileName: "note.png", mime: "image/png", sizeBytes: 4, blobPath: "note.png", isImage: true });
    const url = attachmentDownloadUrl(attachment.id);
    await call("updateTask", { taskId, description: `Edited\n\n![note](${url})` });
    const edited = { at: new Date().toISOString(), by: "You" };
    expect(stored()).toEqual(edited);
    expect((await advisory()).json).toMatchObject({ editedBy: "You" });

    later(1);
    await ok(["update", "EXA-1", "--description", store.tasks.getTask(taskId)!.description], AGENT);
    expect(stored()).toEqual(edited);

    await deleteAttachmentById(bb, store.tasks, attachment.id, { removeDescriptionReferences: true, removeBlobs: async () => {} });
    expect(store.tasks.getTask(taskId)!.description).not.toContain(attachment.id);
    expect(stored()).toEqual(edited);
    expect((await advisory()).json).toMatchObject({ editedBy: "You", editedAt: edited.at });
  });

  it("gives no advisory for an edit before approval or before work", async () => {
    const { draft, ownerState, move, edit, advisory } = await setup();
    await draft();
    await move("in_progress");
    await edit("Before approval");
    await ownerState("approved");
    expect((await advisory()).line).toBeUndefined();

    await move("todo");
    await edit("Approved, not started");
    expect((await advisory()).line).toBeUndefined();
    await move("in_progress");
    expect((await advisory()).line).toBeUndefined();
  });

  it("keeps the advisory through later statuses and a new draft, and hides it outside work", async () => {
    const { draft, ownerState, move, edit, advisory, ok } = await setup();
    await draft();
    await ownerState("approved");
    await move("in_progress");
    await edit("Second");
    await move("done");
    expect((await advisory()).line).toContain("v1");
    await move("todo");
    expect((await advisory()).line).toBeUndefined();
    await move("in_progress");
    await ok(["plan", "set", "EXA-1", "--body", "# Plan\n\nDo more.\n", "--base-version", "1", "--summary", "More", "--kind", "scope"], AGENT);
    expect((await advisory()).line).toContain("v1");
  });

  it("is cleared by a new owner approval, including of the same version", async () => {
    const { draft, ownerState, move, edit, advisory, stored } = await setup();
    await draft();
    await ownerState("approved");
    await move("in_progress");
    await edit("Second");
    const edited = stored();
    await ownerState("changes_requested");
    expect((await advisory()).line).toContain("v1");
    await ownerState("approved");
    expect((await advisory()).line).toBeUndefined();
    expect(stored()).toEqual(edited);
  });

  it("is cleared by a new plan review approval", async () => {
    const { draft, ownerState, move, edit, advisory, stored, call, later, taskId, ok } = await setup();
    await draft();
    await ownerState("approved");
    await move("in_progress");
    await edit("Second");
    const edited = stored();
    await ok(["plan", "set", "EXA-1", "--body", "# Plan\n\nDo more.\n", "--base-version", "1", "--summary", "More", "--kind", "scope"], AGENT);
    later(1);
    await call("approvePlan", { taskId, author: owner });
    expect((await advisory()).line).toBeUndefined();
    expect(stored()).toEqual(edited);
    await edit("Third");
    expect((await advisory()).line).toContain("v2");
  });

  it("leaves the archive version and task record as they were", async () => {
    const { bb, draft, ownerState, move, edit, advisory, show } = await setup();
    await draft();
    await ownerState("approved");
    await move("in_progress");
    const root = await temporary();
    const store = createStore(bb);
    const projectId = (await show()).task.projectId;
    const exported = async (name: string) => {
      await exportProject(bb, store, projectId, join(root, name));
      const archive = await readProjectArchive(bb, undefined, join(root, name));
      return { version: archive.manifest.version, record: archive.records[0]! };
    };
    const before = await exported("before");
    await edit("Second");
    expect((await advisory()).line).toBeDefined();
    const after = await exported("after");
    expect(after.version).toBe(before.version);
    expect(Object.keys(after.record.task).sort()).toEqual(Object.keys(before.record.task).sort());
    expect(JSON.stringify(after.record)).not.toMatch(/description_edited|descriptionChanged|editedBy/);
  });

  it("drops the attribution when an overwrite import replaces the description, and keeps it otherwise", async () => {
    const { bb, draft, ownerState, move, edit, advisory, stored, show, ok } = await setup();
    await draft();
    await ownerState("approved");
    await move("in_progress");
    const store = createStore(bb);
    const projectId = (await show()).task.projectId;
    const snapshot = join(await temporary(), "approved");
    await exportProject(bb, store, projectId, snapshot);
    await edit("Second");
    expect((await advisory()).line).toContain("v1");

    await importProject(bb, store, snapshot, true);
    expect((await show()).task.description).toBe("First");
    expect((await advisory()).line).toBeUndefined();
    expect(stored()).toEqual({ at: null, by: null });

    await edit("Third");
    const edited = stored();
    const sameText = join(await temporary(), "edited");
    await exportProject(bb, store, projectId, sameText);
    await ok(["update", "EXA-1", "--title", "Renamed"]);
    await importProject(bb, store, sameText, true);
    expect((await show()).task.title).toBe("Planned work");
    expect(stored()).toEqual(edited);
    expect((await advisory()).line).toContain("v1");
  });
});
