import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

type Sent = { threadId: string; mode: string; input: Array<{ text: string }> };
const OWNER = { kind: "person", threadId: null, name: "Owner" };

describe("steering reviewer verdicts to the lead", () => {
  describe("plan verdicts", () => {
    const PLAN = "# Plan\n\n## Steps\nAdd the table.\n";
    const AUTHOR = "thr_author";
    const SUBMITTER = "thr_submitter";
    const REVIEWER = "thr_reviewer";

    async function plans(on: boolean | null) {
      const { bb, harness } = createFakePluginHost({
        pluginId: "work-board",
        sdk: { threads: { get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }), send: async () => ({}) } },
      });
      disposers.push(() => harness.dispose());
      await plugin(bb);
      await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
      bb.storage.database().prepare("UPDATE projects SET planning = 'optional'").run();
      if (on !== null) await harness.runCli(["config", "set", "steerReviewerVerdicts", on ? "on" : "off", "--project", "EXA"]);
      await harness.runCli(["create", "--project", "EXA", "--title", "Planned work"]);
      const run = (args: string[], threadId: string) => harness.runCli(args, { threadId });
      const ok = async (args: string[], threadId: string) => {
        const result = await run(args, threadId);
        expect(result, `${args.join(" ")}: ${result.stderr}`).toMatchObject({ exitCode: 0, stderr: "" });
      };
      const modesTo = (threadId: string) => (harness.sdk.callsTo("threads.send") as Array<[Sent]>).filter(([sent]) => sent.threadId === threadId).map(([sent]) => sent.mode);
      await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], AUTHOR);
      // The submitter is the actor, the author's copy is informational.
      await ok(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], SUBMITTER);
      const taskId = JSON.parse((await harness.runCli(["show", "EXA-1", "--json"])).stdout).task.id as string;
      return { harness, ok, modesTo, taskId };
    }

    it.each([[true, "steer-if-active"], [false, "queue-if-active"], [null, "queue-if-active"]] as const)("with the project switch %s, an agent reviewer's changes request and approval reach the submitter %s and the copy stays queued", async (on, mode) => {
      const { ok, modesTo } = await plans(on);
      await ok(["plan", "note", "EXA-1", "--version", "1", "--body", "Fix it."], REVIEWER);
      await ok(["plan", "feedback", "EXA-1", "--version", "1"], REVIEWER);
      expect(modesTo(SUBMITTER)).toEqual([mode]);
      expect(modesTo(AUTHOR)).toEqual(["queue-if-active"]);
      await ok(["plan", "edit", "EXA-1", "--section", "Steps", "--body", "## Steps\nAdd the users table.\n", "--base-version", "1", "--summary", "Specific"], AUTHOR);
      await ok(["plan", "reply", "EXA-1", "N1", "--body", "Done.", "--addressed"], AUTHOR);
      await ok(["plan", "submit", "EXA-1"], SUBMITTER);
      await ok(["plan", "resolve", "EXA-1", "N1", "--version", "2"], REVIEWER);
      await ok(["plan", "approve", "EXA-1", "--version", "2"], REVIEWER);
      expect(modesTo(SUBMITTER).at(-1)).toBe(mode);
      expect(modesTo(AUTHOR).at(-1)).toBe("queue-if-active");
      // The reviewer's wake on submit and a resubmission stay queued.
      expect(modesTo(REVIEWER).every((entry) => entry === "queue-if-active")).toBe(true);
    });

    it("keeps the owner's decisions and state changes queued even when the project steers", async () => {
      const { harness, modesTo, taskId } = await plans(true);
      expect(await harness.callRpc("approvePlan", { taskId, author: OWNER })).toMatchObject({ ok: true });
      expect(await harness.callRpc("setTaskPlanState", { taskId, state: "changes_requested", author: OWNER })).toMatchObject({ ok: true });
      for (const thread of [SUBMITTER, AUTHOR]) expect(modesTo(thread).length).toBeGreaterThan(0);
      for (const thread of [SUBMITTER, AUTHOR, REVIEWER]) expect(modesTo(thread).every((entry) => entry === "queue-if-active"), thread).toBe(true);
    });
  });
});
