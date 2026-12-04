import { describe, expect, it } from "vitest";
import { dockerHealthReasons, evaluateDocker, parseFileTable, type DockerSample } from "./docker-health.js";

describe("Docker health", () => {
  const idle = new Set<string>();
  const sample = (used: number, containers: DockerSample["containers"] = []): DockerSample => ({ files: { used, limit: 100 }, containers });

  it("parses both macOS counters and rejects partial reads", () => {
    expect(parseFileTable("13752\n491520\n")).toEqual({ used: 13752, limit: 491520 });
    expect(parseFileTable("13752\n")).toBeNull();
    expect(parseFileTable("1\n0")).toBeNull();
  });

  it("confirms pressure twice, resets confirmation on mode change, and preserves a hold on unknown", () => {
    const first = evaluateDocker(undefined, "observe", sample(72), 70, 60, idle, 0, true);
    const observation = evaluateDocker(first, "observe", sample(75), 70, 60, idle, 0, true);
    expect(dockerHealthReasons(observation)).toEqual(["file-table"]);
    const holding = evaluateDocker(observation, "hold", sample(75), 70, 60, idle, 0, true);
    expect(dockerHealthReasons(holding)).toEqual([]);
    const active = evaluateDocker(holding, "hold", sample(75), 70, 60, idle, 0, true);
    const unknown = evaluateDocker(active, "hold", { files: null, containers: null }, 70, 60, idle, 0, true);
    expect(dockerHealthReasons(unknown)).toEqual(["file-table"]);
  });

  it("keeps an unlabelled container unknown when a slot is live or was granted between samples", () => {
    const containers = [{ id: "container", slot: null }];
    const first = evaluateDocker(undefined, "hold", sample(20, containers), 70, 60, idle, 0, true);
    const interrupted = evaluateDocker(first, "hold", sample(20, containers), 70, 60, new Set(["lease"]), 1, false);
    expect(dockerHealthReasons(interrupted)).toEqual([]);
    const next = evaluateDocker(interrupted, "hold", sample(20, containers), 70, 60, idle, 1, true);
    expect(dockerHealthReasons(next)).toEqual([]);
    const confirmed = evaluateDocker(next, "hold", sample(20, containers), 70, 60, idle, 1, true);
    expect(dockerHealthReasons(confirmed)).toEqual(["stale-container"]);
  });
});
