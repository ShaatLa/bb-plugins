import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { registerTasksCli } from "../cli";
import { tasksRpcContract } from "./contract";
import { createPlanStore } from "../plans/store";
import { createStructuredStore } from "../structured/store";
import { assertNoSecrets, assertNoSecretsInValue, SecretDetectedError } from "./secret-guard";
import { checkerHits } from "./checker-secrets";

// Synthetic fixtures are assembled to avoid storing token-shaped strings in source.
const token = (prefix: string, length: number) => prefix + "a".repeat(length);
const secret = token("ghp_", 36);

describe("write-time secret guard", () => {
  it.each([
    ...["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"].map((prefix) => ["GitHub token", token(prefix, 82)]),
    ["AWS access key", "AKIA" + "A".repeat(16)],
    ["AWS access key", "ASIA" + "B".repeat(16)],
    ["AWS secret key", 'aws_secret_access_key = "' + "aB/1".repeat(10) + '"'],
    ["private key", ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ")],
    ["private key", ["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" ")],
    ...["a", "b", "p", "r", "s"].map((type) => ["Slack token", token(`xox${type}-`, 32)]),
    ["Google API key", token("AIza", 35)],
    ["JWT", [Buffer.from('{"alg":"HS256"}').toString("base64url"), Buffer.from('{"sub":"test"}').toString("base64url"), "s".repeat(32)].join(".")],
    ["Anthropic API key", token("sk-ant-api03-", 80)],
    ["OpenAI API key", token("sk-", 48)],
    ["OpenAI API key", token("sk-proj-", 120)],
    ["OpenAI API key", token("sk-svcacct-", 100)],
  ])("rejects %s without echoing the value", (pattern, value) => {
    for (const field of ["title", "description", "comment body"]) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          assertNoSecrets(`Before\n${value}\nAfter`, field);
          expect.fail("Expected secret rejection");
        } catch (error) {
          expect(error).toBeInstanceOf(SecretDetectedError);
          expect((error as Error).message).toContain(field);
          expect((error as Error).message).toContain(pattern);
          expect((error as Error).message).not.toContain(value);
        }
      }
    }
  });

  it("allows ordinary text, references and placeholders", () => {
    for (const text of [undefined, "", "Use $OPENAI_API_KEY from the environment.", "ghp_<redacted> sk-... sk-your-key-here", "AWS AKIA/ASIA key names, JWT signing, private key rotation", "Task TSK-12: add GitHub OAuth"])
      expect(() => assertNoSecrets(text, "description")).not.toThrow();
  });

  it("rejects store/RPC/CLI writes atomically and still permits safe edits", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerTasksCli(bb, store, { name: "Work Board", version: "test" });
    const project = store.tasks.createProject({ name: "Guard", prefix: "GRD", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Safe task" });
    const beforeProject = store.tasks.getProject(project.id);
    try {
      expect(() => store.tasks.createTask({ projectId: project.id, title: secret })).toThrow("title");
      expect(() => store.tasks.updateTask(task.id, { description: secret, status: "done" })).toThrow("description");
      expect(() => store.tasks.createComment({ taskId: task.id, kind: "agent", authorName: "Agent", body: secret })).toThrow("comment body");
      const created = tasksRpcContract.createTask.output.parse(await harness.callRpc("createTask", { projectId: project.id, title: "Safe", description: secret }));
      expect(created).toMatchObject({ ok: false, error: { code: "secret_detected" } });
      const updated = tasksRpcContract.updateTask.output.parse(await harness.callRpc("updateTask", { taskId: task.id, title: secret, status: "done" }));
      expect(updated).toMatchObject({ ok: false, error: { code: "secret_detected" } });
      expect(JSON.stringify([created, updated])).not.toContain(secret);
      await expect(harness.callRpc("createComment", { taskId: task.id, body: secret, notify: true })).rejects.toThrow("comment body");
      for (const args of [
        ["create", "--project", "GRD", "--title", secret],
        ["update", task.key, "--description", secret],
        ["comment", task.key, "--body", secret],
      ]) {
        const result = await harness.runCli(args);
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain("detected");
        expect(result.stdout + result.stderr).not.toContain(secret);
      }
      expect(store.tasks.getProject(project.id)).toEqual(beforeProject);
      expect(store.tasks.listTasks()).toEqual([task]);
      expect(store.tasks.listComments(task.id)).toEqual([]);
      expect(harness.realtimeSignals).toEqual([]);
      expect(harness.sdk.calls).toEqual([]);
      expect(store.tasks.updateTask(task.id, { description: "Credentials removed" }).description).toBe("Credentials removed");
    } finally {
      await harness.dispose();
    }
  });
});

describe("classes of the board snapshot checker", () => {
  const jwtHeader = Buffer.from('{"alg":"none"}').toString("base64url");
  const named: [string, string, string][] = [
    ["generic-credential", "to" + "ken=" + "z".repeat(14), "generic-credential"],
    ["header-decoded JWT candidate", [jwtHeader, Buffer.from("{}").toString("base64url"), "s".repeat(32)].join("."), "jwt"],
    ["AWS key id with a 40-character secret", "AK" + "IA" + "Q".repeat(16) + " " + "h".repeat(40), "AWS access key"],
    ["sk-admin-", "sk-" + "admin-" + "x".repeat(30), "OpenAI admin key"],
  ];
  it.each(named)("refuses %s, names the class and field, tells how to rephrase, never echoes", (_label, value, cls) => {
    try { assertNoSecrets(`Context ${value} end`, "comment body"); expect.fail("expected a refusal"); }
    catch (error) {
      const message = (error as Error).message;
      expect(error).toBeInstanceOf(SecretDetectedError);
      expect(error).toMatchObject({ field: "comment body", name: "SecretDetectedError" });
      expect(message).toContain("comment body");
      expect(message).toContain(cls);
      expect(message).toMatch(/placeholder|non-secret identifier/);
      expect(message).not.toContain(value);
    }
  });
  it("keeps authorization wording possible without the value, and does not accept the value after a label", () => {
    expect(() => assertNoSecrets("authorization: <reference>, role authorization wbsr_<id>", "comment body")).not.toThrow();
    expect(() => assertNoSecrets("to" + "ken: wbsr_" + "a".repeat(30), "comment body")).toThrow(/generic-credential/);
    expect(() => assertNoSecrets("a".repeat(40) + " " + "0123456789abcdef".repeat(4), "comment body")).not.toThrow();
  });
  it("scans object keys and decoded strings", () => {
    expect(() => assertNoSecretsInValue({ ["to" + "ken=" + "z".repeat(14)]: 1 }, "evidence")).toThrow(/generic-credential/);
    expect(() => assertNoSecretsInValue({ nested: [{ note: "AK" + "IA" + "Q".repeat(16) }] }, "evidence")).toThrow(/AWS access key/);
  });

  it("refuses at the plan, question, comment, label and project boundaries without writing", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    try {
      const project = store.tasks.createProject({ name: "Guard", prefix: "GRD", color: "blue" });
      store.tasks.updateProject(project.id, { planning: "optional" });
      const task = store.tasks.createTask({ projectId: project.id, title: "Safe task" });
      const plans = createPlanStore(bb.storage.database(), store.tasks);
      const structured = createStructuredStore(bb, store).handlers;
      const bad = "to" + "ken=" + "z".repeat(14);
      expect(() => plans.save({ taskId: task.id, op: "replace", baseVersion: 0, body: `# Plan\n${bad}\n`, summary: "x", author: { kind: "person", threadId: null, name: "Owner" } })).toThrow(/plan: detected generic-credential/);
      expect(plans.get(task.id)).toBeNull();
      await expect(structured.createQuestion({ taskId: task.id, kind: "decision", askedByThread: null, prompt: bad, steps: [], options: ["A", "B"], mode: "single" })).rejects.toThrow(/question: detected generic-credential/);
      const { question } = await structured.createQuestion({ taskId: task.id, kind: "decision", askedByThread: null, prompt: "Which?", steps: [], options: ["A", "B"], mode: "single", allowOther: true });
      await expect(structured.answerQuestion({ questionId: question.id, revision: question.revision, selectedOptionIds: [], answerText: bad, authorName: "Owner" })).rejects.toThrow(/detected generic-credential/);
      expect(store.tasks.createComment({ taskId: task.id, kind: "user", authorName: "Owner", body: "ok" }).body).toBe("ok");
      const comments = store.tasks.listComments(task.id).length;
      expect(() => store.tasks.createComment({ taskId: task.id, kind: "user", authorName: bad, body: "ok" })).toThrow(/comment author/);
      expect(store.tasks.listComments(task.id)).toHaveLength(comments);
      const labels = store.tasks.listLabels(project.id);
      expect(() => store.tasks.createLabel({ projectId: project.id, name: bad, color: "red" })).toThrow(/label name/);
      expect(store.tasks.listLabels(project.id)).toEqual(labels);
      expect(() => store.tasks.updateProject(project.id, { name: bad })).toThrow(/project name/);
      expect(store.tasks.getProject(project.id)!.name).toBe("Guard");
      const folder = store.tasks.createFolder({ name: "Safe folder" });
      expect(() => store.tasks.createFolder({ name: bad })).toThrow(/folder name/);
      expect(() => store.tasks.updateFolder(folder.id, { name: bad })).toThrow(/folder name/);
      expect(store.tasks.listFolders()).toEqual([folder]);
      expect(() => store.tasks.createProject({ name: bad, prefix: "BAD", color: "blue" })).toThrow(/project name/);
      expect(store.tasks.listProjects().map((entry) => entry.prefix)).toEqual(["GRD"]);
    } finally {
      await harness.dispose();
    }
  });
});

it("checks decoded JWT headers without the Node Buffer global", () => {
  const original = globalThis.Buffer;
  try {
    (globalThis as {Buffer?: typeof Buffer}).Buffer = undefined;
    expect(checkerHits("eyJhbGciOiJub25lIn0.eyJ4IjoxfQ.abcdefghijklmno12345")).toContain("jwt");
  } finally { globalThis.Buffer = original; }
});
