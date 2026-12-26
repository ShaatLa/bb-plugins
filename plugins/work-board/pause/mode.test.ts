import { afterEach, describe, expect, it } from "vitest";
import { fixture, fixtures } from "../schedule/fixture";

afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

describe("automatic pause is always on", () => {
  it("has no project switch: the setting is unknown, and a stored off mode changes nothing", async () => {
    const f = fixture();
    const card = f.card("A", "in_progress");
    f.db.prepare("INSERT INTO pause_modes(project_id,mode,changed_at) VALUES (?, 'off', ?)").run(f.tracker.id, new Date().toISOString());
    for (const args of [["get", "autoPause"], ["set", "autoPause", "off"]]) {
      const refused = await f.run(["config", ...args, "--project", f.tracker.prefix]);
      expect(refused.exitCode).not.toBe(0);
      expect(refused.stderr + refused.stdout).toContain("Unknown setting autoPause");
    }
    await expect(f.call("updatePauseMode", { projectId: f.tracker.id, mode: "off" })).rejects.toThrow();
    expect(JSON.parse((await f.run(["show", card.key, "--json"])).stdout).automaticPause).toBe("on for this card");
  });

  it("has no trial report command or RPC, and the card shows no arm", async () => {
    const f = fixture();
    const card = f.card("A", "in_progress");
    expect((await f.run(["pause", "report", "--project", f.tracker.prefix])).exitCode).not.toBe(0);
    await expect(f.call("pauseReport", { projectId: f.tracker.id })).rejects.toThrow();
    const shown = JSON.parse((await f.run(["show", card.key, "--json"])).stdout);
    expect(shown.automaticPause).toBe("on for this card");
    expect(JSON.stringify(shown)).not.toMatch(/control arm|"arm"/);
  });
});
