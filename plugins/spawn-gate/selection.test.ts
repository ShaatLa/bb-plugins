import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import { selectCandidate, type SelectionCandidate } from "./selection";

const hostId = "host_example";
const first = { providerId: "example-a", modelId: "model-a", hostId };
const second = { providerId: "example-b", modelId: "model-b", hostId };
const local = { providerId: "local-models", modelId: "model-local", hostId, local: { hostId, device: "local" } };
const ready = (providerId: string, score = 1) => ({ providerId, route: "direct", state: "ready", score, observedAt: 1, validUntil: 200 });
const exhausted = (providerId: string) => ({ providerId, route: "direct", state: "exhausted", observedAt: 1, validUntil: 200, retryAt: 150 });
const unknown = (providerId: string) => ({ providerId, route: "unknown", state: "unknown", reasonCode: "incomplete_windows" });
function fixture(rows: unknown[], options: { fail?: boolean; local?: boolean; preferred?: unknown; host?: string } = {}) {
  const callRpc = vi.fn(async ({ pluginId }: { pluginId: string }) => {
    if (pluginId === "slots") return { ok: true, data: options.local ? { state: "ready", reasonCode: null } : { state: "busy" } };
    if (options.fail) throw new Error("unavailable");
    return { version: 1, hostId: options.host ?? hostId, now: 1, preferred: options.preferred === undefined ? (rows[0] as {state?: string})?.state === "ready" ? rows[0] : null : options.preferred, providers: rows };
  });
  const bb = { sdk: { plugins: { callRpc } } } as unknown as BbPluginApi;
  return { callRpc, select: (candidates: SelectionCandidate[], author?: string) => selectCandidate(bb, candidates, new AbortController().signal, () => 100, Math.random, author) };
}
describe("provider advice", () => {
  it("uses returned order even against score and input order", async () => {
    const f = fixture([ready(second.providerId, 1), ready(first.providerId, 9)]);
    expect(await f.select([first, second])).toMatchObject({ candidate: second, diagnostics: { returnedOrder: [second.providerId, first.providerId] } });
    expect(f.callRpc).toHaveBeenCalledWith(expect.objectContaining({ method: "limits.preferred.v1", input: { hostId } }));
  });
  it("skips ineligible and appends unlisted candidates", async () => {
    expect(await fixture([ready(second.providerId)]).select([first, { ...second, available: false }])).toMatchObject({ candidate: first });
  });
  it("treats exhaustion and unknown as advisory", async () => {
    expect(await fixture([exhausted(second.providerId), unknown(first.providerId)]).select([first, second])).toMatchObject({ candidate: second });
  });
  it("falls back on unavailable, invalid or expired advice", async () => {
    for (const f of [fixture([], { fail: true }), fixture([ready(second.providerId)], { host: "host_other" }), fixture([{ ...ready(second.providerId), validUntil: 100 }])]) {
      expect(await f.select([first, second])).toMatchObject({ candidate: first });
    }
  });
  it("uses ready local devices but never treats a busy local as cloud", async () => {
    expect(await fixture([ready(first.providerId)], { local: true }).select([first, local])).toMatchObject({ candidate: local });
    expect(await fixture([ready(first.providerId)]).select([first, local])).toMatchObject({ candidate: first });
    expect(await fixture([]).select([local])).toMatchObject({ state: "held", reasonCode: "capacity_unavailable" });
  });
  it("starts an unanswered local model only with a free Slots device", async () => {
    const silent = { ...local, available: false, unanswered: true };
    expect(await fixture([], { local: true }).select([silent])).toMatchObject({ candidate: silent });
    expect(await fixture([]).select([silent])).toMatchObject({ state: "held" });
  });
  it("prefers confirmed non-author, then confirmed author, then places author last", async () => {
    const author = first.providerId;
    expect(await fixture([ready(first.providerId), ready(second.providerId)]).select([first, second], author)).toMatchObject({ candidate: second });
    expect(await fixture([ready(first.providerId), exhausted(second.providerId)]).select([second, first], author)).toMatchObject({ candidate: first });
    expect(await fixture([], { fail: true }).select([first, second], author)).toMatchObject({ candidate: second });
  });
  it("discards duplicate rows and a mismatched preferred row", async () => {
    expect(await fixture([ready(second.providerId), ready(second.providerId)]).select([first, second])).toMatchObject({ candidate: first, diagnostics: { discarded: "invalid" } });
    expect(await fixture([ready(second.providerId)], { preferred: ready(first.providerId) }).select([first, second])).toMatchObject({ candidate: first, diagnostics: { discarded: "invalid" } });
  });
  it("times out an unresponsive RPC and keeps the original order", async () => {
    const bb = { sdk: { plugins: { callRpc: () => new Promise(() => {}) } } } as unknown as BbPluginApi;
    expect(await selectCandidate(bb, [first, second], new AbortController().signal, () => 100))
      .toMatchObject({ candidate: first, diagnostics: { discarded: "timeout" } });
  });
  it("does not ask Tokenomos for local-only candidates", async () => {
    const f = fixture([], { local: true });
    await f.select([local]);
    expect(f.callRpc).not.toHaveBeenCalledWith(expect.objectContaining({ pluginId: "tokenomos" }));
  });
  it("propagates cancellation during an unresponsive RPC", async () => {
    const bb = { sdk: { plugins: { callRpc: () => new Promise(() => {}) } } } as unknown as BbPluginApi;
    const controller = new AbortController();
    const pending = selectCandidate(bb, [first], controller.signal);
    controller.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow("cancelled");
  });
  it("propagates cancellation", async () => {
    const signal = AbortSignal.abort(new Error("cancelled"));
    const bb = {} as BbPluginApi;
    await expect(selectCandidate(bb, [first], signal)).rejects.toThrow("cancelled");
  });
});
