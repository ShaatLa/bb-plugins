import { describe, expect, it } from "vitest";
import { homedir } from "node:os";
import { dockerHealthReasons, dockerHealthSchema, dockerHostView, dockerSample, evaluateDocker, parseInspect, parseFileTable, withObservation, DOCKER_HEALTH_INTERVAL, type DockerHostView, type DockerSample } from "./docker-health.js";
import { dockerHostLine } from "./contract.js";
import { dockerRemoteSchema, parseDockerRemote } from "./schemas.js";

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

  describe("per-machine view", () => {
    const at = 1_000_000;
    const observe = (sample: DockerSample, received = true, prior?: ReturnType<typeof evaluateDocker>) =>
      withObservation(evaluateDocker(prior, "observe", sample, 70, 60, idle, 0, true), prior, sample, received, at, null);

    it("shows known and unknown signals independently, with the reason of each", () => {
      const view = dockerHostView("host_example", true, "observe", observe({ files: null, containers: [], unknown: { files: "command-failed" } }), at + 1);
      expect(view).toMatchObject({ remote: true, files: { state: "unknown", code: "command-failed", lastAt: null }, containers: { state: "known", value: 0, at } });
      const cli = dockerHostView("host_example", true, "observe", observe({ files: { used: 5, limit: 100 }, containers: null, unknown: { containers: "cli-missing" } }), at + 1);
      expect(cli).toMatchObject({ files: { state: "known", value: { used: 5, limit: 100 } }, containers: { state: "unknown", code: "cli-missing" } });
      expect(dockerHostLine({ dockerHosts: [cli] }, "host_example")).toBe("Docker health · not closing this machine · check mode observe · files 5/100 · test containers unknown (cli-missing) · Container inventory unknown does not by itself hold heavy runs");
      // Same unknown inventory: no explanation while holding, with the inventory known, requested off, or disabled.
      const line = (patch: Partial<DockerHostView>) => dockerHostLine({ dockerHosts: [{ ...cli, ...patch }] }, "host_example");
      expect(line({ holding: true, reasons: ["file-table"] })).toBe("Docker health · closing this machine to new heavy work · check mode observe · files 5/100 · test containers unknown (cli-missing) · holding: file-table");
      expect(line({ containers: { state: "known", value: 0, at } })).toBe("Docker health · not closing this machine · check mode observe · files 5/100 · test containers 0 old");
      expect(line({ containers: { state: "unknown", code: "disabled", lastAt: null } })).toBe("Docker health · not closing this machine · check mode observe · files 5/100 · test containers unknown (disabled)");
      const off = dockerHostView("host_other", true, "off", undefined, at);
      expect(dockerHostLine({ dockerHosts: [cli, off] }, "host_other")).toBe("Docker health · not closing this machine · check mode off · files unknown (disabled) · test containers unknown (disabled)");
    });

    it("keeps the last-known time, and treats a reading older than two intervals as expired", () => {
      const first = observe(sample(5));
      const failed = withObservation(evaluateDocker(first, "observe", { files: null, containers: null }, 70, 60, idle, 0, true), first, { files: null, containers: null, unknown: { files: "timeout", containers: "timeout" } }, false, at + 60_000, null);
      expect(dockerHostView("host_example", true, "observe", failed, at + 60_000)).toMatchObject({ files: { state: "unknown", code: "timeout", lastAt: at }, containers: { state: "unknown", code: "timeout", lastAt: at } });
      expect(dockerHostView("host_example", true, "observe", first, at + 2 * DOCKER_HEALTH_INTERVAL)).toMatchObject({ files: { state: "known" } });
      expect(dockerHostView("host_example", true, "observe", first, at + 2 * DOCKER_HEALTH_INTERVAL + 1)).toMatchObject({ files: { state: "unknown", code: "expired", lastAt: at } });
    });

    it("reads off, not-yet-probed and old stored states as unknown with their own code", () => {
      expect(dockerHostView("host_example", true, "off", undefined, at)).toMatchObject({ mode: "off", holding: false, files: { code: "disabled" }, containers: { code: "disabled" } });
      expect(dockerHostView("host_example", true, "hold", undefined, at)).toMatchObject({ files: { code: "pending" } });
      const old = dockerHealthSchema.parse(JSON.parse(JSON.stringify(evaluateDocker(undefined, "observe", sample(5), 70, 60, idle, 0, true))));
      expect(old.observed).toBeUndefined();
      expect(dockerHostView("host_example", false, "observe", old, at)).toMatchObject({ files: { state: "unknown", code: "pending" } });
    });
  });

  it("validates the per-machine setting and parses it", () => {
    expect(dockerRemoteSchema.safeParse("").success).toBe(true);
    expect(dockerRemoteSchema.safeParse("host_a=observe:default,host_b=hold:alt-1:ci-").success).toBe(true);
    for (const bad of ["host_a=observe", "host_a=on:default", "host_a=observe:../x", "host_a=observe:default:a/b", "host_a=observe:default,host_a=hold:default", "host_a=observe:default:"])
      expect(dockerRemoteSchema.safeParse(bad).success).toBe(false);
    expect(parseDockerRemote("host_a=observe:default,host_b=hold:alt:ci-")).toEqual(new Map([
      ["host_a", { mode: "observe", profile: "default", entry: "host_a=observe:default" }],
      ["host_b", { mode: "hold", profile: "alt", prefix: "ci-", entry: "host_b=hold:alt:ci-" }],
    ]));
  });

  describe("expired observations", () => {
    const I = DOCKER_HEALTH_INTERVAL;
    const dead = [{ id: "a".repeat(64), slot: "lease-gone" }];
    const step = (prior: ReturnType<typeof evaluateDocker> | undefined, sample: DockerSample, now: number) =>
      withObservation(evaluateDocker(prior, "hold", sample, 70, 60, idle, 0, true, now), prior, sample, true, now, null);
    const both = (used: number, containers: DockerSample["containers"]): DockerSample => ({ files: { used, limit: 100 }, containers });

    it("does not carry a file-table confirmation across a gap, and the hold stays through it", () => {
      const first = step(undefined, both(80, []), 0);
      expect(dockerHealthReasons(step(first, both(80, []), I))).toEqual(["file-table"]);
      expect(dockerHealthReasons(step(first, both(80, []), 2 * I))).toEqual(["file-table"]);
      expect(dockerHealthReasons(step(first, both(80, []), 2 * I + 1))).toEqual([]);
      const held = step(step(first, both(80, []), I), both(80, []), 2 * I);
      // Active before the gap: one good reading after it neither clears nor re-confirms; two fresh good readings clear.
      const afterGap = step(held, both(10, []), 10 * I);
      expect(dockerHealthReasons(afterGap)).toEqual(["file-table"]);
      expect(dockerHealthReasons(step(afterGap, both(10, []), 11 * I))).toEqual([]);
    });

    it("does not carry an inventory confirmation or unlabelled-container memory across a gap", () => {
      const first = step(undefined, both(10, dead), 0);
      expect(dockerHealthReasons(step(first, both(10, dead), I))).toEqual(["stale-container"]);
      expect(dockerHealthReasons(step(first, both(10, dead), 2 * I + 1))).toEqual([]);
      const unlabelled = [{ id: "b".repeat(64), slot: null }];
      const seen = step(undefined, both(10, unlabelled), 0);
      expect(dockerHealthReasons(step(seen, both(10, unlabelled), I))).toEqual(["stale-container"]);
      expect(dockerHealthReasons(step(seen, both(10, unlabelled), 2 * I + 1))).toEqual([]);
    });

    it("keeps each signal's series separate when only one of them was unknown for a while", () => {
      // The inventory was unknown (and last known over two intervals ago): its series restarts while the file-table incident stays.
      const first = step(undefined, both(80, dead), 0);
      const filesOnly = step(first, { files: { used: 80, limit: 100 }, containers: null, unknown: { containers: "timeout" } }, I);
      expect(dockerHealthReasons(filesOnly)).toEqual(["file-table"]);
      const later = step(filesOnly, both(80, dead), 3 * I + 1);
      expect(dockerHealthReasons(later)).toEqual(["file-table"]);
      expect(later.stale.bad).toBe(1);
    });

    it("keeps an active stale-container hold when the inventory is unknown, including a disabled prefix", () => {
      const held = step(step(undefined, both(10, dead), 0), both(10, dead), I);
      expect(dockerHealthReasons(held)).toEqual(["stale-container"]);
      const unknown = step(held, { files: { used: 10, limit: 100 }, containers: null, unknown: { containers: "disabled" } }, 2 * I);
      expect(dockerHealthReasons(unknown)).toEqual(["stale-container"]);
      expect(dockerHealthReasons(step(unknown, { files: { used: 10, limit: 100 }, containers: null, unknown: { containers: "disabled" } }, 3 * I))).toEqual(["stale-container"]);
    });
  });

  it("reads an unlabelled container from the real inspect shape as a known inventory", () => {
    const id = "a".repeat(64), now = Date.parse("2026-01-10T00:00:00Z"), created = "2026-01-01T00:00:00Z";
    const line = (lease: string | null, use: string | null) => JSON.stringify([id, "/ci-db", created, lease, use]);
    expect(parseInspect(line(null, null), 1, "ci-", now)).toEqual({ list: [{ id, slot: null }] });
    expect(parseInspect(line("lease-1", null), 1, "ci-", now)).toEqual({ list: [{ id, slot: "lease-1" }] });
    expect(parseInspect(line("lease-1", "use-1"), 1, "ci-", now)).toEqual({ list: [{ id, slot: "use-1" }] });
    expect(parseInspect(JSON.stringify([id, "/ci-db", created, 5, null]), 1, "ci-", now)).toEqual({ code: "invalid-sample" });
  });

  it.runIf(process.platform === "darwin")("names the missing Docker socket as the inventory reason and an empty prefix as a disabled inventory", async () => {
    const socket = `${homedir()}/.colima/no-such-profile/docker.sock`;
    const signal = AbortSignal.timeout(5000);
    expect(await dockerSample(socket, "ci-", Date.now(), signal, ["/nonexistent/docker"])).toMatchObject({ containers: null, unknown: { containers: "socket-missing" } });
    // An empty prefix asks for no inventory: unknown, never a clean list.
    expect(await dockerSample(socket, "", Date.now(), signal, ["/nonexistent/docker"])).toMatchObject({ containers: null, unknown: { containers: "disabled" } });
  });
});
