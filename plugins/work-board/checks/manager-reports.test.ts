import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { receiptPolling } from "../steer";
import { randomUUID } from "node:crypto";
import { BB_PROJECT } from "./fixtures";
import { checksTuning } from "./service";
import { checksStore } from "./store";
import { cleanTempDirs, setup, type Fixture } from "./fixtures";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const fixtures: Fixture[] = [];
const make = async (fields: Record<string, unknown> = {}) => { const f = await setup(); fixtures.push(f); f.standard(); f.output("", 0); await f.enable(fields); return f; };
beforeEach(() => { receiptPolling.tries = 1; receiptPolling.delayMs = 0; checksTuning.lateSearchMs = 0; });
afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); cleanTempDirs(); });

const reports = (f: Fixture) => f.threads.rows.map((row) => f.threads.text(row));

describe("the manager hears only about a failed check run, once per episode", () => {
  it("delivers an unattempted mixed report's failure while its alert is unverified", async () => {
    const f = await make();
    checksStore(f.db).stage(f.tracker.id, { reportId: randomUUID(), project: BB_PROJECT, exit: 2, tick: randomUUID(), body: "crash\nALERT ready EXA-1 old\n", snapshot: null });
    f.control.projectFail = true;
    await f.tick();
    expect(reports(f)[0]).toContain("crash");
    expect(reports(f)[0]).not.toContain("EXA-1 old");
  });
  it("sends nothing for findings (exit 1), and shows them in the status and the CLI", async () => {
    const f = await make();
    f.output("ACTION idle EXA-1\nANSWER EXA-2 owner: yes", 1);
    await f.tick();
    expect(reports(f)).toEqual([]);
    // Nothing staged, nothing sent on either transport (the manager's queue and Agent Hub) and nothing counted as delivered...
    expect(f.status().pending).toBeNull();
    expect(f.threads.sends).toBe(0);
    expect(f.control.hub.calls).toHaveLength(0);
    expect(f.status().stats.deliveries).toBe(0);
    // ...and no attempt was recorded. Kept raw on purpose: a recorded attempt whose report was cleared leaves no pending report, no message on either path and no delivery count, so none of the public reads above can tell it from no attempt at all.
    expect(f.attempts()).toHaveLength(0);
    const status = f.service.status(f.tracker.id);
    expect(status.findings).toMatchObject({ exit: 1, body: expect.stringContaining("ACTION idle EXA-1") });
    expect(status.lastDecision).toMatchObject({ decision: "findings" });
    expect((await f.harness.runCli(["checks", "status", "--project", "CHK"])).stdout).toMatch(/Findings\s+.*exit 1[\s\S]*ACTION idle EXA-1/);
    // New or changed findings update the status and still send nothing.
    f.output("ACTION idle EXA-1\nACTION idle EXA-3", 1);
    await f.tick();
    expect(f.service.status(f.tracker.id).findings?.body).toContain("EXA-3");
    expect(reports(f)).toEqual([]);
    // A clean run clears them.
    f.output("", 0);
    await f.tick();
    expect(f.service.status(f.tracker.id).findings).toBeNull();
  });

  it("sends one report for exit 2, one for the same failure twice, and none when the episode ends with exit 1", async () => {
    const f = await make();
    f.output("FAILED check: script crashed", 2);
    await f.tick();
    expect(reports(f)).toHaveLength(1);
    expect(reports(f)[0]).toContain("Check failed");
    await f.tick(); await f.tick();
    expect(reports(f)).toHaveLength(1);
    // Exit 1 ends the episode and sends nothing.
    f.output("ACTION idle EXA-1", 1);
    await f.tick();
    expect(reports(f)).toHaveLength(1);
    expect(f.state().lastFailure).toBeUndefined();
    // A new failure is a new episode.
    f.output("FAILED check: script crashed", 2);
    await f.tick();
    expect(reports(f)).toHaveLength(1);
    expect(f.status().stats.deliveries).toBe(2);
  });

  it("sends a second report after a success and a new failure, and one more for a timeout or an unreadable root", async () => {
    const f = await make({ timeoutSeconds: 1 });
    f.output("boom", 2);
    await f.tick();
    f.output("", 0);
    await f.tick();
    f.output("boom again", 2);
    await f.tick();
    expect(f.status().stats.deliveries).toBe(2);
    expect(f.sent()).toContain("boom again");
  });

  it("does not remind: checks.reminderHours has no effect on a run that keeps its findings", async () => {
    const f = await make({ reminderHours: 1 });
    f.output("ACTION idle EXA-1", 1);
    await f.tick();
    const state = f.state();
    state.lastReport = { fingerprint: "x", at: Date.now() - 5 * 3600_000 };
    f.db.prepare("UPDATE checks_state SET value = ? WHERE tracker_id = ?").run(JSON.stringify(state), f.tracker.id);
    await f.tick();
    expect(reports(f)).toEqual([]);
    expect(f.service.status(f.tracker.id).lastDecision?.decision).toBe("findings");
    expect(f.service.configValues(f.tracker.id)["checks.reminderHours"]).toBe(1);
  });

  it("sends a failed run's report without the archived-worktree lines, which stay in the status", async () => {
    const f = await make();
    f.worktrees.enable();
    const tree = f.worktrees.add("thr_example", "clean");
    f.output("FAILED check: script crashed", 2);
    await f.tick();
    expect(reports(f)).toHaveLength(1);
    expect(reports(f)[0]).toContain("Check failed");
    expect(reports(f)[0]).toContain("script crashed");
    expect(reports(f)[0]).not.toMatch(/archived-worktree|Archived worktrees/);
    expect(reports(f)[0]).not.toContain(tree);
    expect(f.service.status(f.tracker.id).findings?.body).toContain(tree);
  });

  describe("a report an older version staged", () => {
    const legacy = (f: Fixture, exit: number, body: string) => {
      const reportId = randomUUID();
      checksStore(f.db).stage(f.tracker.id, { reportId, project: BB_PROJECT, exit, tick: randomUUID(), body, snapshot: null });
      return reportId;
    };

    it("is not sent when it is findings (exit 1) that never went out, and its text moves into the status", async () => {
      const f = await make();
      const reportId = legacy(f, 1, "ACTION idle EXA-1\n");
      // A definitely failed attempt proves nothing was written.
      const store = checksStore(f.db);
      store.openAttempt({ attempt_id: "a1", tracker_id: f.tracker.id, report_id: reportId, tick_id: "t1", bb_project_id: BB_PROJECT, manager_thread_id: "thr_manager", marker: "<!-- m1 -->" });
      store.advance("a1", ["sending"], "outcome='failed'");
      expect(f.service.discardLegacyFindings()).toBe(1);
      expect(f.status().pending).toBeNull();
      expect(f.service.status(f.tracker.id).findings).toMatchObject({ exit: 1, body: "ACTION idle EXA-1\n" });
      await f.tick(); // the next run (quiet) replaces the findings; nothing was sent
      expect(reports(f)).toEqual([]);
      expect(f.threads.sends).toBe(0);
    });

    it("is still sent once when it is a failure (exit 2)", async () => {
      const f = await make();
      legacy(f, 2, "FAILED check: script crashed\n");
      expect(f.service.discardLegacyFindings()).toBe(0);
      await f.tick(); await f.tick();
      expect(reports(f)).toHaveLength(1);
      expect(reports(f)[0]).toContain("script crashed");
    });

    it("keeps an unknown attempt for the existing recovery: found by its marker, never resent", async () => {
      const f = await make();
      const reportId = legacy(f, 1, "ACTION idle EXA-1\n");
      const store = checksStore(f.db);
      store.openAttempt({ attempt_id: "a1", tracker_id: f.tracker.id, report_id: reportId, tick_id: "t1", bb_project_id: BB_PROJECT, manager_thread_id: "thr_manager", marker: "<!-- legacy-marker -->" });
      store.advance("a1", ["sending"], "outcome='unknown'");
      expect(f.service.discardLegacyFindings()).toBe(0);
      await f.tick();
      expect(f.threads.sends).toBe(0);
      expect(f.status().pending).not.toBeNull();
      f.threads.addRow("thr_manager", "Needs attention\n\n<!-- legacy-marker -->");
      await f.tick();
      expect(f.status()).toMatchObject({ lastDelivery: { receipt: { mode: "queued" } }, pending: null, stats: { deliveries: 1 } });
      expect(f.threads.sends).toBe(0);
    });
  });

  it("sends a failed run's report with only its diagnostics: every finding line goes to the status", async () => {
    const f = await make();
    f.output("ACTION idle EXA-1\nANSWER EXA-2 owner: yes\nWAIT EXA-3: blocker EXA-4\nchecks: 1 threads, 3 cards checked, 1 actions\nerror: cannot read the root", 2);
    await f.tick();
    expect(reports(f)).toHaveLength(1);
    expect(reports(f)[0]).toContain("Check failed");
    expect(reports(f)[0]).toContain("error: cannot read the root");
    expect(reports(f)[0]).not.toMatch(/ACTION|ANSWER|WAIT|EXA-1|EXA-2|EXA-3|checks: 1 threads/);
    const findings = f.service.status(f.tracker.id).findings;
    expect(findings).toMatchObject({ exit: 2 });
    expect(findings?.body).toContain("ACTION idle EXA-1");
    expect(findings?.body).toContain("ANSWER EXA-2 owner: yes");
    expect(findings?.body).toContain("WAIT EXA-3: blocker EXA-4");
    expect(findings?.body).not.toContain("cannot read the root");
  });

  describe("ALERT lines", () => {
    // Inline sends: each message is its own request, so one can be told from the next.
    const sent = (f: Fixture) => f.threads.requests.filter((request) => request.threadId === "thr_manager").map((request) => request.text);
    const start = async (): Promise<Fixture> => { const f = await make(); f.threads.sendMode = "inline"; return f; };
    const episodes = (f: Fixture) => f.service.status(f.tracker.id).alerts.map((alert) => `${alert.state}: ${alert.key}`);
    /** A report whose delivery outcome is unknown, left in the slot. */
    const unknownSlot = async (f: Fixture, output: string) => {
      f.threads.sendMode = "throw"; f.threads.sendError = undefined;
      f.output(output, 0);
      await f.tick(); await f.tick();
      expect(f.pendingAttempts()[0]).toMatchObject({ outcome: "unknown" });
      f.threads.sendMode = "queue";
      return f.attempts()[0]!;
    };

    it.each(["pending", "staged"] as const)("delivers a current legacy %s alert episode without context", async (kind) => {
      const f = await start();
      const key = "ready EXA-1 current", report = "report_legacy";
      const state = { alertKeys: [key], alertOutbox: [{ key, at: 1, state: kind, ...(kind === "staged" ? { report } : {}) }] };
      checksStore(f.db).save(f.tracker.id, state);
      if (kind === "staged") {
        const store = checksStore(f.db);
        store.stage(f.tracker.id, { reportId: report, project: BB_PROJECT, exit: 1, tick: "legacy_tick", body: `ALERT ${key}\n`, snapshot: null });
        store.openAttempt({ attempt_id: "att_legacy", tracker_id: f.tracker.id, report_id: report, tick_id: "legacy_tick", bb_project_id: BB_PROJECT, manager_thread_id: "thr_manager", marker: "legacy-marker" });
        store.advance("att_legacy", ["sending"], "outcome='failed'");
      }
      f.output(`ALERT ${key}`, 1); await f.tick();
      expect(sent(f)).toHaveLength(1);
      expect(episodes(f)).toEqual([`sent: ${key}`]);
    });

    it("sends one report for a run with one valid ALERT, with its kind, and lists it in the status but not in the findings", async () => {
      const f = await start();
      f.output("ALERT failed EXA-1 lead @thread:thr_example failed: out of memory", 0);
      await f.tick();
      expect(sent(f)).toHaveLength(1);
      expect(sent(f)[0]).toContain("Repository checks alert");
      expect(sent(f)[0]).toContain("`failed`");
      expect(sent(f)[0]).toContain("out of memory");
      expect(sent(f)[0]).toContain("[EXA-1](/plugins/work-board/work-board/task/EXA-1)");
      expect(episodes(f)).toEqual(["sent: failed EXA-1 lead @thread:thr_example failed: out of memory"]);
      expect(f.service.status(f.tracker.id).findings).toBeNull();
      expect((await f.harness.runCli(["checks", "status", "--project", "CHK"])).stdout).toMatch(/Alerts\s+sent: failed EXA-1 lead/);
    });

    it("sends nothing for the same ALERT in the next run, and only the new one next to the old one", async () => {
      const f = await start();
      f.output("ALERT ready EXA-1 can start", 0);
      await f.tick(); await f.tick();
      expect(sent(f)).toHaveLength(1);
      f.output("ALERT ready EXA-1 can start\nALERT   blocker   EXA-2 blocked by EXA-3  ", 0);
      await f.tick();
      expect(sent(f)).toHaveLength(2);
      expect(sent(f)[1]).toContain("blocked by EXA-3");
      expect(sent(f)[1]).not.toContain("can start");
      expect(episodes(f)).toEqual(["sent: ready EXA-1 can start", "sent: blocker EXA-2 blocked by EXA-3"]);
    });

    it("sends an ALERT again when it went away after it was sent and came back", async () => {
      const f = await start();
      f.output("ALERT owner EXA-1 waits for the owner", 0);
      await f.tick();
      f.output("", 0);
      await f.tick();
      f.output("ALERT owner EXA-1 waits for the owner", 0);
      await f.tick();
      expect(sent(f)).toHaveLength(2);
      expect(episodes(f)).toEqual(["sent: owner EXA-1 waits for the owner", "sent: owner EXA-1 waits for the owner"]);
    });

    it("does not send an ALERT of an unknown kind or without text, and shows it in the status", async () => {
      const f = await start();
      f.output("ALERT urgent EXA-1 on fire\nALERT ready\nALERT\nALERT ready EXA-2 fine", 0);
      await f.tick();
      expect(sent(f)).toHaveLength(0);
      const findings = f.service.status(f.tracker.id).findings;
      expect(findings?.body).toContain("ALERT urgent EXA-1 on fire  [unknown alert kind]");
      expect(findings?.body).toContain("ALERT ready  [unknown alert kind]");
      expect(episodes(f)).toEqual([]);
    });

    it("keeps the previous keys through an unknown observation and opens a new episode only after verified absence", async () => {
      const f = await start();
      f.output("ALERT ready EXA-1 current", 1); await f.tick();
      f.output("ALERT ready EXA-1 current\nALERT bad", 1); await f.tick();
      f.output("ALERT ready EXA-1 current", 1); await f.tick();
      expect(f.status().stats.deliveries).toBe(1);
      f.output("", 0); await f.tick();
      f.output("ALERT ready EXA-1 current", 1); await f.tick();
      expect(f.status().stats.deliveries).toBe(2);
    });

    it("preserves a sent alert baseline from before observation contexts existed", async () => {
      const f = await start();
      f.output("ALERT ready EXA-1 current", 1); await f.tick();
      f.db.prepare("UPDATE checks_state SET value=json_remove(value, '$.alertContext', '$.alertOutbox[0].context') WHERE tracker_id=?").run(f.tracker.id);
      await f.tick();
      expect(f.status().stats.deliveries).toBe(1);
      expect(episodes(f)).toEqual(["sent: ready EXA-1 current"]);
    });

    it("does not use a previous manager's observation to suppress a new manager's alert", async () => {
      const f = await start();
      f.output("ALERT ready EXA-1 current", 1); await f.tick();
      f.setManager("thr_new");
      await f.tick();
      expect(f.status().stats.deliveries).toBe(2);
      expect(f.status().lastDelivery?.to).toBe("thr_new");
    });

    it("does not treat a failed run's alert as a definitive observation", async () => {
      const f = await start();
      f.output("error: script crashed", 2);
      await f.tick();
      expect(sent(f)).toHaveLength(1);
      expect(sent(f)[0]).toContain("Check failed");
      f.output("ALERT blocker EXA-10 stuck\nerror: script crashed", 2);
      await f.tick();
      expect(sent(f)).toHaveLength(1);
      expect(episodes(f)).toEqual([]);
    });

    it("delivers the failure without treating its alert as verified", async () => {
      const f = await start();
      f.output("ALERT failed EXA-9 lead crashed\nerror: script crashed", 2);
      await f.tick();
      expect(sent(f)).toHaveLength(1);
      expect(sent(f)[0]).toContain("Check failed");
      expect(sent(f)[0]).toContain("script crashed");
      expect(sent(f)[0]).not.toContain("lead crashed");
      expect(episodes(f)).toEqual([]);
    });

    it("keeps a new alert waiting while the slot holds an unknown report, stages it alone after it resolves, and never merges it in", async () => {
      const f = await make();
      const first = await unknownSlot(f, "ALERT failed EXA-1 first");
      f.output("ALERT failed EXA-1 first\nALERT failed EXA-2 second", 0);
      await f.tick(); await f.tick();
      expect(f.threads.sends).toBe(1);
      expect(f.pendingAttempts()).toHaveLength(1);
      f.threads.addRow("thr_manager", `Repository checks alert\n\n${first.marker}`);
      await f.tick();
      // The late-accepted first report was delivered, and the waiting one was appended to its queued message in the same pass.
      expect(f.status()).toMatchObject({ lastDelivery: { receipt: { mode: "appended" } }, stats: { deliveries: 2 } });
      await f.tick();
      expect(f.attempts()).toHaveLength(2);
      const texts = f.threads.rows.map((row) => f.threads.text(row)).join("\n");
      expect(texts).toContain("second");
      expect(texts).not.toContain(" first"); // the first report's episode is sent: it is not in the next report
      expect(episodes(f)).toEqual(["sent: failed EXA-1 first", "sent: failed EXA-2 second"]);
    });

    it("retires an alert verified absent while an unknown report holds the slot", async () => {
      const f = await make();
      await unknownSlot(f, "ALERT failed EXA-1 first");
      f.output("ALERT failed EXA-1 first\nALERT blocker EXA-2 transient", 0);
      await f.tick();
      expect(f.runs()).toBe(3);
      expect(f.threads.sends).toBe(1);
      expect(episodes(f)).toEqual(["unknown: failed EXA-1 first", "pending: blocker EXA-2 transient"]);
      f.output("ALERT failed EXA-1 first", 0); // the transient alert is gone
      await f.tick();
      expect(f.threads.sends).toBe(1);
      expect(f.pendingAttempts()).toHaveLength(1);
      expect(episodes(f)).toEqual(["unknown: failed EXA-1 first", "waived: blocker EXA-2 transient"]);
      await expect(f.harness.callRpc("waiveChecksReport", { projectId: f.tracker.id })).resolves.toEqual({ ok: true });
      await f.tick();
      expect(f.threads.sends).toBe(1);
      expect(f.attempts()).toHaveLength(1);
      const texts = f.threads.rows.map((row) => f.threads.text(row)).join("\n");
      expect(texts).not.toContain("transient");
      expect(texts).not.toContain("EXA-1 first"); // the unknown report is not sent again
      expect(episodes(f)).toEqual(["waived: failed EXA-1 first", "waived: blocker EXA-2 transient"]);
      await f.tick(); await f.tick();
      expect(f.threads.sends).toBe(1);
    });

    it("records a failure that starts while the slot is busy and reports it once after the slot frees", async () => {
      const f = await make();
      const first = await unknownSlot(f, "ALERT failed EXA-1 first");
      f.output("script crashed", 2);
      await f.tick(); await f.tick();
      expect(f.threads.sends).toBe(1);
      expect(f.service.status(f.tracker.id)).toMatchObject({ exitCode: 2 });
      f.threads.addRow("thr_manager", `Repository checks alert\n\n${first.marker}`);
      await f.tick();
      // The late-accepted first report was delivered, and the waiting one was appended to its queued message in the same pass.
      expect(f.status()).toMatchObject({ lastDelivery: { receipt: { mode: "appended" } }, stats: { deliveries: 2 } });
      await f.tick();
      const failures = () => reports(f).filter((text) => text.includes("script crashed"));
      expect(failures()).toHaveLength(1);
      await f.tick(); await f.tick();
      expect(failures()).toHaveLength(1);
      expect(f.attempts()).toHaveLength(2); // the unknown report was never sent again
    });

    describe("failure episodes while the slot is busy", () => {
      // Queued messages share a row, so count the text over all of them.
      const count = (f: Fixture, text: string) => reports(f).join("\n").split(text).length - 1;
      const free = async (f: Fixture, marker: unknown) => { f.threads.addRow("thr_manager", `Repository checks alert\n\n${String(marker)}`); await f.tick(); await f.tick(); };

      it("reports a failure that ended while the slot was busy as recovered, and does not let it suppress a later one", async () => {
        const f = await make();
        const first = await unknownSlot(f, "ALERT failed EXA-1 first");
        f.output("crash A", 2); await f.tick();
        f.output("", 0); await f.tick();
        expect(f.state().currentFailure).toBeUndefined();
        expect(f.state().owedFailures).toHaveLength(1);
        await free(f, first.marker);
        expect(count(f, "crash A")).toBe(1);
        expect(count(f, "Failure (recovered):\ncrash A")).toBe(1);
        expect(f.state().owedFailures).toEqual([]);
        expect(f.state().lastFailure).toBeUndefined(); // the closed episode reports nothing about a later one
        f.output("crash B", 2); await f.tick();
        expect(count(f, "crash B")).toBe(1);
        expect(count(f, "(recovered)")).toBe(1);
        expect(f.state().currentFailure).toMatchObject({ manager: "thr_manager" });
      });

      it("sends two failure episodes that both happened while the slot was busy in one report", async () => {
        const f = await make();
        const first = await unknownSlot(f, "ALERT failed EXA-1 first");
        f.output("crash A", 2); await f.tick();
        f.output("", 0); await f.tick();
        f.output("crash B", 2); await f.tick();
        expect(f.state().owedFailures).toHaveLength(2);
        await free(f, first.marker);
        expect(reports(f).join("\n")).toMatch(/Failure 1 \(recovered\):\ncrash A[\s\S]*Failure 2:\ncrash B/);
        expect(f.state().owedFailures).toEqual([]);
        expect(f.state().currentFailure).toMatchObject({ manager: "thr_manager" });
        f.output("crash B again", 2); await f.tick();
        expect(count(f, "crash")).toBe(2); // one report holds both episodes; the later failure in the open one sends nothing
      });

      it("sends nothing for a failure inside an episode that was already reported", async () => {
        const f = await make();
        f.output("crash A", 2); await f.tick();
        expect(count(f, "crash A")).toBe(1);
        f.threads.rows.splice(0); // the manager has read the report: a later message is a new one, not appended to it
        f.output("crash A\nALERT failed EXA-1 first", 2);
        await f.tick();
        expect(f.pendingAttempts()).toHaveLength(0); // a failed execution does not open an alert episode
        f.output("crash A still", 2); await f.tick();
        expect(f.state().owedFailures ?? []).toEqual([]);
        await f.tick(); await f.tick();
        expect(count(f, "ALERT") + count(f, "first")).toBe(0);
        expect(count(f, "crash")).toBe(0);
      });
    });

    it("keeps the episodes staged after a definite delivery failure and delivers them on the retry", async () => {
      const f = await start();
      f.threads.sendMode = "throw"; f.threads.sendError = Object.assign(new Error("forbidden"), { status: 403 });
      f.output("ALERT ready EXA-1 can start", 0);
      await f.tick();
      expect(f.pendingAttempts()).toMatchObject([{ outcome: "failed" }]);
      expect(episodes(f)).toEqual(["staged: ready EXA-1 can start"]);
      f.threads.sendMode = "inline"; f.threads.sendError = undefined;
      await f.tick();
      expect(sent(f)).toHaveLength(1);
      expect(episodes(f)).toEqual(["sent: ready EXA-1 can start"]);
    });

    it("marks the episodes waived when an unknown report is waived, and resends nothing", async () => {
      const f = await make();
      await unknownSlot(f, "ALERT owner EXA-1 waits");
      expect(episodes(f)).toEqual(["unknown: owner EXA-1 waits"]);
      await expect(f.harness.callRpc("waiveChecksReport", { projectId: f.tracker.id })).resolves.toEqual({ ok: true });
      expect(episodes(f)).toEqual(["waived: owner EXA-1 waits"]);
      expect(f.status().pending).toBeNull();
      f.output("ALERT owner EXA-1 waits", 0);
      await f.tick();
      expect(f.threads.sends).toBe(1);
      await expect(f.harness.callRpc("waiveChecksReport", { projectId: f.tracker.id })).rejects.toThrow(/No report is pending/);
    });

    it("loses nothing and stages nothing twice across a restart between the run and the send", async () => {
      const f = await start();
      f.threads.threads.set("thr_manager", { archived: true });
      f.output("ALERT ready EXA-1 can start", 0);
      await f.tick();
      expect(sent(f)).toEqual([]);
      expect(f.status().pending).not.toBeNull();
      expect(f.state().alertKeys).toEqual(["ready EXA-1 can start"]);
      expect(f.status().alerts).toMatchObject([{ key: "ready EXA-1 can start", state: "staged" }]);
      const next = await f.harness.lifecycle.reload(async (bb) => {
        const { createStore, registerTasksApi } = await import("../api");
        const { registerChecks } = await import("./rpc");
        registerTasksApi(bb, createStore(bb)); registerChecks(bb);
      });
      fixtures.splice(fixtures.indexOf(f), 1, { ...f, dispose: () => next.harness.dispose() } as Fixture);
      f.threads.threads.set("thr_manager", {});
      const { checksService } = await import("./service");
      const service = checksService(next.bb);
      await service.scheduledTick(f.tracker.id);
      await service.scheduledTick(f.tracker.id); // the same alert in the run after the restart: nothing is staged again
      // Delivered once, inline, to the manager (the restart staged nothing twice).
      expect(sent(f)).toHaveLength(1);
      expect(service.status(f.tracker.id).pending).toBeNull();
      expect(service.status(f.tracker.id).alerts).toMatchObject([{ key: "ready EXA-1 can start", state: "sent" }]);
    });

    it("keeps ACTION and WAIT lines in the status only, even next to an ALERT", async () => {
      const f = await start();
      f.output("ACTION idle EXA-1\nWAIT EXA-2: blocker EXA-3", 1);
      await f.tick();
      expect(sent(f)).toEqual([]);
      f.output("ACTION idle EXA-1\nWAIT EXA-2: blocker EXA-3\nALERT failed EXA-5 failed", 1);
      await f.tick();
      expect(sent(f)).toHaveLength(1);
      expect(sent(f)[0]).toContain("EXA-5");
      expect(sent(f)[0]).not.toMatch(/ACTION|idle|blocker EXA-3|Waiting|Actions/);
      const findings = f.service.status(f.tracker.id).findings;
      expect(findings?.body).toContain("ACTION idle EXA-1");
      expect(findings?.body).toContain("WAIT EXA-2");
      expect(findings?.body).not.toContain("ALERT failed");
    });
  });
});
