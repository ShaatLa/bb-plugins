import { afterEach, describe, expect, it } from "vitest";
import type { FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { createPlanStore } from "./store";
import { MIGRATIONS } from "../db/schema";
import { AGENT, setupPlanHost } from "../views/plan/test-setup";

const harnesses: FakePluginHarness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});
const OWNER = { kind: "person" as const, threadId: null, name: "You" };

async function host() {
  const h = setupPlanHost(harnesses);
  h.store.tasks.updateProject(h.project.id, { strictPlanning: "on" });
  await h.save({ baseVersion: 0, body: "# Plan\n\n- one\n", summary: "Plan" });
  const plans = createPlanStore(h.db, h.store.tasks);
  const recap = () => plans.head(h.task.id)!.recap!;
  const set = (text: string | null) => plans.setRecap(h.task.id, text, AGENT);
  const ack = (revision: number, baseline?: number | null) => plans.acknowledgeRecap(h.task.id, revision, OWNER, baseline);
  return { ...h, plans, recap, set, ack };
}

describe("Overview baseline", () => {
  it("has none before the owner reads anything, and plain text is all there is", async () => {
    const h = await host();
    h.set("First.");
    expect(h.recap()).toMatchObject({ revision: 1, baselineRevision: null, baselineBody: null });
  });

  it("keeps the acknowledged text through several rewrites and a clear, and moves only on the next acknowledgement", async () => {
    const h = await host();
    h.set("First.");
    h.ack(1, null);
    expect(h.recap()).toMatchObject({ acknowledged: true, baselineRevision: 1, baselineBody: "First." });
    h.set("Second.");
    h.set("Third.");
    expect(h.recap()).toMatchObject({ revision: 3, baselineRevision: 1, baselineBody: "First.", acknowledged: false });
    h.set(null);
    expect(h.recap()).toMatchObject({ body: null, baselineRevision: 1, baselineBody: "First." });
    h.set("First.");
    expect(h.recap()).toMatchObject({ revision: 5, baselineRevision: 1, baselineBody: "First." });
    h.set("Fifth.");
    h.ack(6, 1);
    expect(h.recap()).toMatchObject({ acknowledged: true, baselineRevision: 6, baselineBody: "Fifth." });
    h.set("Sixth.");
    expect(h.recap()).toMatchObject({ baselineRevision: 6, baselineBody: "Fifth." });
  });

  it("refuses an acknowledgement shown a stale current revision or a stale baseline, and an old pair after the baseline moved", async () => {
    const h = await host();
    h.set("First.");
    h.ack(1, null);
    h.set("Second.");
    h.set("Third.");
    // The owner's view shows r3 against r1; the Recap changes under it.
    h.set("Fourth.");
    expect(() => h.ack(3, 1)).toThrow(expect.objectContaining({ code: "stale_recap" }));
    // Another view acknowledges r4; the first view's old pair no longer applies, and nothing is approved twice.
    h.ack(4, 1);
    expect(() => h.ack(4, 1)).toThrow(expect.objectContaining({ code: "stale_recap" }));
    // A repeat with the pair as it is now is a no-op.
    expect(h.ack(4, 4)).toMatchObject({ changed: false });
    // A wrong baseline for a view with none is refused as well.
    h.set("Fifth.");
    expect(() => h.ack(5, null)).toThrow(expect.objectContaining({ code: "stale_recap" }));
    expect(h.recap().acknowledged).toBe(false);
    // An old caller without the field is only checked against the current revision.
    expect(h.ack(5)).toMatchObject({ changed: true });
  });

  it("keeps the pair check before the idempotent return: after {5,3} is applied, {5,5} is a no-op and {5,3} is still refused", async () => {
    const h = await host();
    for (const text of ["One.", "Two.", "Three.", "Four.", "Five."]) {
      h.set(text);
      if (text === "Three.") h.ack(3);
    }
    expect(h.recap()).toMatchObject({ revision: 5, baselineRevision: 3, baselineBody: "Three." });
    expect(h.ack(5, 3)).toMatchObject({ changed: true });
    expect(h.ack(5, 5)).toMatchObject({ changed: false });
    expect(() => h.ack(5, 3)).toThrow(expect.objectContaining({ code: "stale_recap", message: expect.stringContaining("r5 now, not r3") }));
    expect(h.recap()).toMatchObject({ acknowledged: true, baselineRevision: 5 });
  });

  it("accepts an explicit null pair when the acknowledged text is not held, and captures the current text", async () => {
    const h = await host();
    h.set("First.");
    h.ack(1);
    h.set("Second.");
    h.set("Third.");
    // The text of r1 was never kept (as for a plan acknowledged before baselines were stored).
    h.db.prepare("UPDATE task_plans SET recap_ack_body = NULL WHERE task_id = ?").run(h.task.id);
    expect(h.recap()).toMatchObject({ revision: 3, baselineRevision: null, baselineBody: null, acknowledgedAt: expect.any(String) });
    expect(() => h.ack(3, 1)).toThrow(expect.objectContaining({ code: "stale_recap" }));
    expect(h.ack(3, null)).toMatchObject({ changed: true });
    expect(h.recap()).toMatchObject({ baselineRevision: 3, baselineBody: "Third." });
  });
});

describe("Overview baseline migration", () => {
  it("backfills only a plan whose current text is the acknowledged revision", async () => {
    const h = await host();
    h.set("First.");
    h.ack(1);
    h.set("Second.");
    const other = h.store.tasks.createTask({ projectId: h.project.id, title: "Other" });
    await h.harness.callRpc("saveTaskPlan", { taskId: other.id, summary: "Plan", author: AGENT, op: "replace", baseVersion: 0, body: "# Plan\n\n- one\n" });
    h.plans.setRecap(other.id, "Read.", AGENT);
    h.plans.acknowledgeRecap(other.id, 1, OWNER);
    h.db.prepare("UPDATE task_plans SET recap_ack_body = NULL").run();
    const migrate = MIGRATIONS.at(-18) as string;
    expect(migrate).toContain("recap_ack_body");
    h.db.exec(migrate.slice(migrate.indexOf("UPDATE")));
    expect(h.plans.head(h.task.id)!.recap).toMatchObject({ revision: 2, baselineRevision: null, baselineBody: null });
    expect(h.plans.head(other.id)!.recap).toMatchObject({ revision: 1, baselineRevision: 1, baselineBody: "Read." });
  });
});
