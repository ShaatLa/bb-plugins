import { expect, it } from "vitest";
import { createFakeThreads, setup } from "../attention/fixtures";
import { deliverReport, deliverWithReceipt, notifyThread } from ".";
import { ORACLE_PREFIX } from "../structured/oracle";
import { createStructuredStore } from "../structured/store";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { vi } from "vitest";

it.each(["notice", "report", "marked"] as const)("keeps Oracle bytes intact before a queued %s", async kind => {
  const threads = createFakeThreads();
  const f = setup(threads, { start: false });
  try {
    const body = ORACLE_PREFIX + '{"example":true}';
    const original = threads.addRow("thr_example", body);
    if (kind === "notice") await notifyThread(f.bb, "thr_example", "Notice");
    else if (kind === "report") await deliverReport(f.bb, "thr_example", "Report", false, () => true);
    else await deliverWithReceipt(f.bb, "thr_example", "Marked", "<!-- example -->");
    expect(threads.text(original)).toBe(body);
    expect(threads.rows).toHaveLength(2);
    expect(threads.updates).toBe(0);
  } finally { await f.harness.dispose(); }
});

it("keeps an ordinary notice and two Oracle revisions in separate queued rows", async () => {
  const threads = createFakeThreads();
  const f = setup(threads, { start: false });
  try {
    f.harness.sdk.stub("threads.get", async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: "proj_example", status: "active" }));
    f.db.prepare("INSERT INTO oracle_settings(tracker_id, bb_project_id, thread_id) VALUES (?, ?, ?)").run(f.tracker.id, "proj_example", "thr_example");
    await notifyThread(f.bb, "thr_example", "Ordinary notice");
    const ordinary = threads.text(threads.rows[0]!);
    const task = f.card("Example");
    const structured = createStructuredStore(f.bb, f.store);
    const { question } = await structured.handlers.createQuestion({ taskId: task.id, kind: "decision", askedByThread: null, prompt: "Choose?", mode: "single", options: ["Yes"] });
    await structured.handlers.updateQuestion({ questionId: question.id, revision: 1, prompt: "Choose now?", steps: [], mode: "single", options: question.options, authorName: "Owner" });
    await vi.waitFor(() => expect(threads.rows).toHaveLength(3));
    expect(threads.text(threads.rows[0]!)).toBe(ordinary);
    const copies = threads.rows.slice(1).map(row => threads.text(row));
    expect(copies.every(text => text.startsWith(ORACLE_PREFIX))).toBe(true);
    expect(copies.map(text => JSON.parse(text.slice(ORACLE_PREFIX.length)).revision)).toEqual([1, 2]);
    expect(threads.updates).toBe(0);
  } finally { await f.harness.dispose(); }
});
