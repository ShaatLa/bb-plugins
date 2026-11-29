import { describe, expect, it } from "vitest";
import { openEpisodes } from "./alerts";
import type { AlertEpisode } from "./store";

const unsent = (episode: AlertEpisode) => episode.state === "pending" || episode.state === "staged";
const pending = (key: string, at = 1): AlertEpisode => ({ key, at, state: "pending" });

describe("the alert outbox", () => {
  it("opens an episode for a key that is present now and was not in the previous run", () => {
    expect(openEpisodes([], [], ["ready EXA-1 a"], 5, unsent)).toEqual([pending("ready EXA-1 a", 5)]);
    expect(openEpisodes([pending("ready EXA-1 a")], ["ready EXA-1 a"], ["ready EXA-1 a"], 9, unsent)).toEqual([pending("ready EXA-1 a")]);
  });

  it("keeps an unsent episode whose key disappeared, so a short-lived alert still reaches the manager", () => {
    const outbox = [pending("failed EXA-1 short-lived")];
    expect(openEpisodes(outbox, ["failed EXA-1 short-lived"], [], 9, unsent)).toEqual(outbox);
  });

  it("joins a reappearance before staging to the unsent episode: delivered once", () => {
    const outbox = [pending("blocker EXA-2 flapping")];
    const gone = openEpisodes(outbox, ["blocker EXA-2 flapping"], [], 5, unsent);
    expect(openEpisodes(gone, [], ["blocker EXA-2 flapping"], 6, unsent)).toEqual(outbox);
    const staged: AlertEpisode[] = [{ key: "blocker EXA-2 flapping", at: 1, state: "staged", report: "r1" }];
    expect(openEpisodes(staged, [], ["blocker EXA-2 flapping"], 6, unsent)).toEqual(staged);
  });

  it("opens a new episode for a key that comes back after it was delivered, or when its report is unknown", () => {
    const sent: AlertEpisode[] = [{ key: "owner EXA-3 waits", at: 1, state: "sent" }];
    expect(openEpisodes(sent, [], ["owner EXA-3 waits"], 7, unsent)).toEqual([...sent, pending("owner EXA-3 waits", 7)]);
    const staged: AlertEpisode[] = [{ key: "owner EXA-3 waits", at: 1, state: "staged", report: "r1" }];
    expect(openEpisodes(staged, [], ["owner EXA-3 waits"], 7, () => false)).toEqual([...staged, pending("owner EXA-3 waits", 7)]);
  });
});
