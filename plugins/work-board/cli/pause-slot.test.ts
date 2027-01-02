import { afterEach, expect, it } from "vitest";
import { fixture, fixtures } from "../schedule/fixture";
import { getLimit } from "../active-limit/store";

afterEach(async () => { await Promise.all(fixtures.splice(0).map(f => f.dispose())); });

it("reports a delivery PR holding a slot only for a plain pause with a limit", async () => {
  const f = fixture();
  f.world.installed = false;
  const target = f.card("Delivery", "in_progress");
  const other = f.card("Other", "in_progress");
  const now = new Date().toISOString();
  const url = "https://github.com/owner/repo/pull/1";
  f.db.prepare("INSERT INTO task_pr_links(task_id, identity, payload) VALUES (?,?,?)").run(target.id, "owner/repo#1", JSON.stringify({ taskId: target.id, provider: "github", host: "github.com", repository: "owner/repo", number: 1, url, remoteId: null, role: "delivers", part: null, source: "manual", confirmed: true, excluded: false, createdAt: now, updatedAt: now }));
  const setLimit = async (limit: number | null) => {
    const result = await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit, expectedRevision: getLimit(f.db, f.tracker.id).revision });
    expect(result.status).toBe("saved");
  };
  const pause = async (key: string, ...args: string[]) => {
    const result = await f.run(["pause", key, "--reason", "waiting", "--for", "2h", ...args]);
    expect(result.exitCode, result.stderr).toBe(0);
    return result.stdout;
  };
  await setLimit(2);
  expect(await pause(target.key)).toContain(`holds a slot because of its delivery PR: ${url}`);
  const json = JSON.parse(await pause(target.key, "--json"));
  expect(json.slotWarning).toContain("--until-merged <PR> or --until-done <card>");
  expect(await pause(other.key)).not.toContain("holds a slot because");
  expect(await pause(target.key, "--until-done", other.key)).not.toContain("holds a slot because");
  await setLimit(null);
  expect(await pause(target.key)).not.toContain("holds a slot because");
  expect(JSON.parse(await pause(target.key, "--json"))).not.toHaveProperty("slotWarning");
});
