import { afterEach, describe, expect, it } from "vitest";
import { goLive } from "../attention/fixtures";
import { fixture, fixtures } from "../schedule/fixture";
import { treatment } from "./executor";
import { pauseMode, setPauseMode } from "./store";

afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

describe("automatic pause is On or Off", () => {
  it("reads a stored ab as on, and refuses ab on every write path", async () => {
    const f = fixture();
    f.db.prepare("INSERT INTO pause_modes(project_id,mode,changed_at) VALUES (?, 'ab', ?)").run(f.tracker.id, new Date().toISOString());
    expect(pauseMode(f.db, f.tracker.id)).toBe("on");
    const got = JSON.parse((await f.run(["config", "get", "autoPause", "--project", f.tracker.prefix, "--json"])).stdout);
    expect(JSON.stringify(got)).toContain('"on"');
    await expect(f.call("updatePauseMode", { projectId: f.tracker.id, mode: "ab" })).rejects.toMatchObject({ issues: [{ message: "the A/B trial was ended; choose on or off" }] });
    const set = await f.run(["config", "set", "autoPause", "ab", "--project", f.tracker.prefix]);
    expect(set.exitCode).not.toBe(0);
    expect(set.stderr + set.stdout).toMatch(/the A\/B trial was ended; choose on or off/);
    expect(await f.call("updatePauseMode", { projectId: f.tracker.id, mode: "on" })).toEqual({ mode: "on" });
    expect(await f.call("updatePauseMode", { projectId: f.tracker.id, mode: "off" })).toEqual({ mode: "off" });
  });

  it("treats every card of a project that has it on, and none when it is off", async () => {
    const f = fixture();
    await goLive(f);
    const cards = Array.from({ length: 24 }, (_, index) => f.card(`Card ${index}`, "in_progress"));
    expect(cards.every((card) => !treatment(f.db, f.tracker.id, card.id))).toBe(true);
    setPauseMode(f.db, f.tracker.id, "on");
    expect(cards.every((card) => treatment(f.db, f.tracker.id, card.id))).toBe(true);
    f.db.prepare("UPDATE pause_modes SET mode='ab' WHERE project_id=?").run(f.tracker.id);
    expect(cards.every((card) => treatment(f.db, f.tracker.id, card.id))).toBe(true);
  });

  it("has no trial report command or RPC, and the card shows no arm", async () => {
    const f = fixture();
    const card = f.card("A", "in_progress");
    expect((await f.run(["pause", "report", "--project", f.tracker.prefix])).exitCode).not.toBe(0);
    await expect(f.call("pauseReport", { projectId: f.tracker.id })).rejects.toThrow();
    setPauseMode(f.db, f.tracker.id, "on");
    const shown = JSON.parse((await f.run(["show", card.key, "--json"])).stdout);
    expect(shown.automaticPause).toBe("on for this card");
    expect(JSON.stringify(shown)).not.toMatch(/control arm|"arm"/);
  });
});
