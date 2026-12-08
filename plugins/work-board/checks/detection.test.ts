import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { receiptPolling } from "../steer";
import { checksTuning } from "./service";
import { reportContents } from "./reports";
import { formatNotification } from "./notification";
import { cleanTempDirs, MANAGER, setup, type Fixture } from "./fixtures";

const fixtures: Fixture[] = [];
const make = async (fields: Record<string, unknown> = {}) => {
  const f = await setup(); fixtures.push(f); f.standard(); await f.enable(fields); return f;
};
beforeEach(() => { receiptPolling.tries = 1; receiptPolling.delayMs = 0; checksTuning.lateSearchMs = 0; });
afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); cleanTempDirs(); });

/** Accepted deliveries so far, as the status counts them (at the tick that delivered each). */
const delivered = (f: Fixture) => f.status().stats.deliveries;
/** Runs one tick with this script output and reports how many deliveries it added. */
const step = async (f: Fixture, text: string, code = 0, candidate: string | null = null) => {
  f.output(text, code, candidate);
  const before = delivered(f);
  await f.tick();
  return delivered(f) - before;
};
const summary = (threads: number, cards: number, actions: number) => `checks: ${threads} threads, ${cards} cards checked, ${actions} actions`;
const idle = (key: string, minutes: number) => `ACTION no-active-thread ${key}: no active session for ${minutes} min`;

describe("change detection", () => {





















  it("ignores the candidate on a failure", async () => {
    const f = await make({ snapshots: true });
    expect(await step(f, "boom", 2, '{"v":1}')).toBe(1);
    expect(f.delivery()).toMatchObject({ committed: null, pending_snapshot: null });
  });

  it("records a failed refresh as a refresh failure and a script failure as its own stage, without running the script", async () => {
    const f = await make();
    f.control.remote = "file:///nonexistent/example";
    await f.tick();
    expect(f.runs()).toBe(0);
    expect(f.status()).toMatchObject({ exitCode: 2, failureStage: "refresh", refreshFailures: 1 });
    expect(f.threads.text(f.threads.rows[0]!)).toContain("Checkout refresh failed");
    f.control.remote = f.repo.url;
    f.control.projectFail = true;
    f.db.prepare("UPDATE checks_state SET value = json_remove(value, '$.refreshRetryAt')").run();
    await f.tick();
    expect(f.status()).toMatchObject({ failureStage: "refresh", refreshFailures: 2 });
  });
});

describe("report text", () => {

  it("normalizes volatile counters in the item fingerprint", () => {
    const a = reportContents(1, `${idle("EXA-1", 5)}\nACTION provider-idle x: 40% used, idle 3 h`);
    const b = reportContents(1, `ACTION provider-idle x: 90% used, idle 9 h\n${idle("EXA-1", 500)}`);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(new Set(a.changes.noteworthy)).toEqual(new Set(b.changes.noteworthy));
  });
});
