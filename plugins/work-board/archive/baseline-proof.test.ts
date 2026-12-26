import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it, vi } from "vitest";
import { createStore } from "../api";
import { createPlanStore } from "../plans/store";
import { exportProject } from ".";
import { readDod, setDodChecked } from "../dod/store";
import { registerAttachments, saveAttachmentFromBytes } from "../attachments";

vi.mock("node:crypto", async original => ({ ...await original<typeof import("node:crypto")>(), randomBytes: (size: number) => Buffer.alloc(size) }));

it("keeps pinned-base bytes and versions without simple Definition of done", async () => {
  vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00.000Z"), toFake: ["Date"] });
  const root = await mkdtemp(join(tmpdir(), "work-board-base-"));
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { files: {
    read: async ({ path }: { path: string }) => { const bytes = await readFile(path); const contentEncoding = isUtf8(bytes) ? "utf8" : "base64"; return { path, content: bytes.toString(contentEncoding), contentEncoding, sizeBytes: bytes.length }; },
    write: async ({ path, content, contentEncoding }: { path: string; content: string; contentEncoding?: "base64" | "utf8" }) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, Buffer.from(content, contentEncoding ?? "utf8")); return { outcome: "written" }; },
    mkdir: async ({ path }: { path: string }) => { await mkdir(path, { recursive: true }); return { ok: true }; },
    move: async ({ sourcePath, destinationPath }: { sourcePath: string; destinationPath: string }) => { await rename(sourcePath, destinationPath); return { ok: true }; },
    remove: async ({ path }: { path: string }) => { await rm(path, { recursive: true, force: true }); return { ok: true }; },
    listPaths: async ({ path }: { path: string }) => { const paths: Array<{ name: string; path: string; kind: "file" | "directory" }> = []; const walk = async (dir: string) => { for (const entry of await readdir(dir, { withFileTypes: true })) { const child = join(dir, entry.name); paths.push({ name: entry.name, path: child, kind: entry.isDirectory() ? "directory" : "file" }); if (entry.isDirectory()) await walk(child); } }; try { await walk(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } return { paths, truncated: false }; },
  } } });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Large", description: "x".repeat(1024 * 1024 + 8) });
    store.tasks.createComment({ taskId: task.id, kind: "user", authorName: "Owner", body: "Proof" });
    store.tasks.updateProject(project.id, { planning: "optional" });
    const plans = createPlanStore(bb.storage.database(), store.tasks);
    for (let i = 0; i < 5; i++) plans.save({ taskId: task.id, op: "replace", baseVersion: i, body: `# Plan ${i + 1}\n\nExample`, summary: `Version ${i + 1}`, author: { kind: "person", threadId: null, name: "Owner" } });
    store.tasks.updateTask(task.id, { status: "done" });
    const hashes = async (base: string) => { const result: Record<string, string> = {}; const walk = async (dir: string) => { for (const entry of await readdir(dir, { withFileTypes: true })) { const path = join(dir, entry.name); if (entry.isDirectory()) await walk(path); else result[relative(base, path).replace(task.id, "TASK")] = createHash("sha256").update(await readFile(path)).digest("hex"); } }; await walk(base); return result; };
    await exportProject(bb, store, project.id, join(root, "ordinary"));
    await exportProject(bb, store, project.id, join(root, "paged"), undefined, { pageLargeTaskRecords: true });
    expect(JSON.parse(await readFile(join(root, "ordinary/project.json"), "utf8")).version).toBe(30);
    expect(JSON.parse(await readFile(join(root, "paged/project.json"), "utf8"))).toMatchObject({ version: 40, recordVersion: 30 });
    const actual = { ordinary: await hashes(join(root, "ordinary")), paged: await hashes(join(root, "paged")) };
    expect(actual).toEqual(BASELINE);
    if (process.env.WORK_BOARD_SAMPLE_ROOT) {
      registerAttachments(bb, store.tasks);
      const sample = store.tasks.createProject({ name: "Synthetic sample", prefix: "SYN", color: "blue" });
      store.tasks.updateProject(sample.id, { dodEnabled: "on" });
      const card = store.tasks.createTask({ projectId: sample.id, title: "Synthetic card", dodItems: ["Verify the result"] });
      const proof = store.tasks.createComment({ taskId: card.id, kind: "user", authorName: "Example", body: "Synthetic proof" });
      await saveAttachmentFromBytes(store.tasks, Buffer.from("Synthetic attachment"), { commentId: proof.id, fileName: "proof.txt" });
      setDodChecked(bb.storage.database(), store.tasks, card.id, readDod(bb.storage.database(), card.id)!.items[0]!.id, true, proof.id, "Example");
      await exportProject(bb, store, sample.id, join(process.env.WORK_BOARD_SAMPLE_ROOT, "ordinary"));
      bb.storage.database().prepare("UPDATE tasks SET description=? WHERE id=?").run("x".repeat(1024 * 1024 + 8), card.id);
      await exportProject(bb, store, sample.id, join(process.env.WORK_BOARD_SAMPLE_ROOT, "paged"), undefined, { pageLargeTaskRecords: true });
    }
  } finally { await harness.dispose(); await rm(root, { recursive: true, force: true }); vi.useRealTimers(); }
});
// Project manifests omit the removed settings, except the constant gitSync.titleDiscovery; task bytes remain pinned.
const BASELINE = {
  ordinary: { "project.json": "0cee699c1ecf036b3a16a25e98017c60a776abf011b9f47943e568c574c4fde0", "tasks/TASK.json": "55dc769c9fa4e85f328874fbe164455c245762b1aab1a649050571a462f613d3" },
  paged: { "project.json": "af81235d7924e369615580cdf7c2285b7dd33db49580796bd742a077e7443e17", "task-pages/TASK/1.part": "a5437af44084f6330962305355f7dbe987b7e52628c885fb4701975fc8bcef76", "task-pages/TASK/2.part": "645151f6811faa84c46eef1a9d5db4129e146a8445b2ce60dcc838c27ff8662f", "tasks/TASK.json": "f5e6c9079c302e84ff19d1c7f08265fb74b98f9914403a9886a7c843aaf3974c" },
};
