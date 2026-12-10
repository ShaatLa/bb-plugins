import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import { selectCandidate, type SelectionCandidate } from "./selection";

const hostId = "host_example";
const first = { providerId: "example-a", modelId: "model-a", route: "direct", hostId } as const;
const second = { providerId: "example-b", modelId: "model-b", route: "pooled", hostId } as const;
const local = { providerId: "local", modelId: "model-local", local: { hostId, device: "local" } };
const now = 100;
const known = (candidate: SelectionCandidate, score: number) => ({
  ...candidate, state: "known", coverage: { usable: 1, measured: 1, paidKeys: 0 },
      windows: [{ key: "weekly", accountId: "example-account", usedPercent: 20,
        observedAt: 1, resetsAt: 4_000_000_000_000, lengthMs: 604_800_000 }], score, reasonCode: null, observedAt: 90, validUntil: 110,
});

function selector(roomScores: unknown[], deviceReady = false, fail = false) {
  const callRpc = vi.fn(async ({ pluginId }: { pluginId: string }) => {
    if (pluginId === "slots") return { ok: true, data: deviceReady ?
      { state: "ready", reasonCode: null } : { state: "not_ready", reasonCode: "capacity" } };
    if (fail) throw new Error("Quota service unavailable");
    return { version: 1, roomScores };
  });
  const bb = { sdk: { plugins: { callRpc } } } as unknown as BbPluginApi;
  const select = (candidates: SelectionCandidate[], choose?: () => number, author?: string) =>
    selectCandidate(bb, candidates, new AbortController().signal, () => now, choose, author);
  return { select, callRpc };
}

describe("candidate selection", () => {
  it("holds for unavailable or expired evidence and verified exhaustion", async () => {
    for (const fixture of [selector([], false, true), selector([
      { ...known(first, 9), validUntil: now }, known(second, 0),
    ])]) {
      await expect(fixture.select([first, second])).resolves.toMatchObject({
        state: "held", reasonCode: "quota_unavailable", evidenceAt: now,
        evidence: [{ scoreState: "unknown" }, { providerId: second.providerId }],
      });
    }
  });

  it("chooses verified positive room over unknown in either input order", async () => {
    const { select } = selector([known(second, 0.3)]);
    for (const candidates of [[first, second], [second, first]]) {
      await expect(select(candidates)).resolves.toMatchObject({ state: "selected", candidate: second });
    }
  });

  it("prefers an exact ready local device and otherwise uses verified quota", async () => {
    const ready = selector([known(first, 10)], true);
    await expect(ready.select([first, local])).resolves.toMatchObject({
      state: "selected", candidate: local, reasonCode: "local_ready",
    });
    expect(ready.callRpc).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: "slots", method: "localModelReadiness", input: local.local,
    }));
    await expect(selector([known(first, 10)]).select([first, local])).resolves.toMatchObject({
      state: "selected", candidate: first, reasonCode: "quota_room",
    });
  });

  it("does not accept duplicate or mismatched score evidence", async () => {
    const { select } = selector([
      known(first, 1), { ...known(first, 1), state: "unknown", score: null },
      { ...known(second, 2), route: "direct" },
    ]);
    await expect(select([first, second])).resolves.toMatchObject({ state: "held" });
  });

  it("uses an author only after all other candidates lack confirmed readiness", async () => {
    const author = first.providerId;
    await expect(selector([known(first, 9), known(second, 1)]).select([first, second], undefined, author))
      .resolves.toMatchObject({ state: "selected", candidate: second });
    await expect(selector([known(first, 9), known(second, 0)]).select([second, first], undefined, author))
      .resolves.toMatchObject({ state: "selected", candidate: first });
    await expect(selector([]).select([first], undefined, author)).resolves.toMatchObject({ state: "held" });
    await expect(selector([known(first, 1)]).select([first], undefined, author))
      .resolves.toMatchObject({ state: "selected", candidate: first });
  });

  it("samples equally ranked choices without a fixed winner", async () => {
    const { select } = selector([known(first, 1), known(second, 1)]);
    await expect(select([first, second], () => 0)).resolves.toMatchObject({ candidate: first });
    await expect(select([first, second], () => 0.99)).resolves.toMatchObject({ candidate: second });
  });
});
