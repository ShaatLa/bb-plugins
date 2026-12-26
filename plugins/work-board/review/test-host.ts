import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect } from "vitest";
import { createStore } from "../api";
import plugin from "../server";
import { DEFAULT_SESSION_ROLES, writeCatalog } from "../session-roles/catalog";

export const projectId = "proj_example";
export const reviewer = "thr_review0001";
export const head = "0123456789abcdef0123456789abcdef01234567";

/** A card whose catalog also holds project-chosen role names: `review`, `reviewer` and `auditor`. */
export async function reviewHost() {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", agentSkillIds: ["work-board", "work-board-oracle"] });
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId }));
  harness.sdk.stub("threads.queuedMessages.list", async () => []);
  harness.sdk.stub("threads.send", async () => undefined);
  await plugin(bb);
  const db = bb.storage.database();
  const { tasks } = createStore(bb);
  const cli = async (argv: string[], threadId?: string) => {
    const result = await harness.runCli(argv, threadId ? { threadId } : {});
    expect(result, result.stderr).toMatchObject({ exitCode: 0 });
    return result.stdout!;
  };
  await cli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  await cli(["create", "--project", "EXA", "--title", "Card"]);
  db.prepare("UPDATE projects SET linked_bb_project_id=? WHERE prefix='EXA'").run(projectId);
  const task = tasks.getTaskByKey("EXA-1")!;
  writeCatalog(db, task.projectId, [...DEFAULT_SESSION_ROLES, { key: "review", label: "Review" }, { key: "reviewer", label: "Reviewer" }, { key: "auditor", label: "Auditor" }], 0);
  const attach = async (threadId: string, role: string) => {
    await cli(["attach", task.key, "--thread", threadId]);
    await setRole(threadId, role);
  };
  const setRole = async (threadId: string, role: string) => {
    const link = tasks.listTaskThreads(task.id).find((entry) => entry.threadId === threadId)!;
    await harness.callRpc("updateTaskThreadRole", { taskId: task.id, threadId, role, expected: { role: link.role, historicalLead: !!link.historicalLead } });
  };
  const recorded = () => tasks.listComments(task.id).filter((comment) => comment.evidence);
  return { bb, harness, db, tasks, task, cli, attach, setRole, recorded };
}
