import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { registerGateCli } from "./cli";
import { createMetrics } from "./metrics";

const PROJECT = "proj_example";
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function setup(startedAt = "2026-01-01T00:00:00.000Z") {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(startedAt));
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate", sdk: { projects: { list: async () => [{ id: PROJECT, name: "Example" }, { id: "proj_other", name: "Other" }] } } });
  cleanups.push(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  const metrics = await createMetrics(bb, db);
  const unused = vi.fn();
  registerGateCli(bb, { start: unused, activity: unused, clearOpenSpawns: unused, report: metrics.report, cardReport: metrics.cardReport,
    configGet: unused, configSet: unused, readInstructions: unused, checkSource: unused, getSource: unused });
  const run = (args: string[], context: { projectId?: string } = {}) => harness.behavior.runCli(["report", ...args], context);
  const summary = async (from = "2026-01-02", to = from, card = "EXA-1") => {
    const output = await run(["--project", PROJECT, "--card", card, "--from", from, "--to", to, "--json"]);
    expect(output.exitCode, output.stderr).toBe(0);
    return JSON.parse(output.stdout!);
  };
  const at = (timestamp: string, operation: "start" | "dry-run" | "dispatch", reason: string, card: string | null, projectId = PROJECT) => {
    vi.setSystemTime(new Date(timestamp));
    metrics.record(projectId, operation, reason, { parentThreadId: "thr_parent", card });
  };
  const decide = (state: "held" | "selected", operation: "start" | "dry-run", card = "EXA-1", projectId = PROJECT) => {
    const base = { projectId, parentThreadId: "thr_parent", card, sourceCommit: null, attemptId: null, operation, evidenceAt: 0, candidates: [] };
    metrics.recordSelection(state === "held" ? { ...base, state, reasonCode: "provider_not_ready", selected: null }
      : { ...base, state, reasonCode: "provider_order", selected: { providerId: "example", modelId: "sample", hostId: null, device: null } });
  };
  return { db, metrics, run, summary, at, decide };
}

function sample(f: Awaited<ReturnType<typeof setup>>) {
  const noon = (minute: number) => `2026-01-02T12:0${minute}:00.000Z`;
  f.at(noon(0), "start", "provider_not_ready", "EXA-1");
  f.at(noon(1), "start", "provider_not_ready", "EXA-1");
  f.at(noon(2), "start", "project_active_card_limit", "EXA-1");
  f.at(noon(3), "dry-run", "provider_not_ready", "EXA-1");
  f.at(noon(4), "start", "provider_not_ready", "EXA-2");
  f.at(noon(5), "start", "invalid_arguments", null);
  f.at(noon(6), "dispatch", "missing_admission", null);
  f.at(noon(7), "start", "success", "EXA-1");
  f.at(noon(8), "start", "provider_not_ready", "EXA-1", "proj_other");
  f.decide("held", "start");
  f.decide("selected", "start");
  f.decide("selected", "dry-run");
  f.decide("selected", "start", "EXA-2");
  f.decide("held", "start", "EXA-1", "proj_other");
}

it("summarizes one card's failed starts and decisions beside the project totals", async () => {
  const f = await setup();
  sample(f);
  const result = await f.summary();
  expect(result).toEqual({
    projectId: PROJECT, from: "2026-01-02", to: "2026-01-02", coverageStartedAt: "2026-01-01T00:00:00.000Z", incomplete: [],
    card: {
      key: "EXA-1", startFailures: 3,
      reasons: [{ reason: "provider_not_ready", count: 2 }, { reason: "project_active_card_limit", count: 1 }],
      repeatedReasons: ["provider_not_ready"], providerDecisions: { selected: 1, held: 1 },
    },
    projectTotals: { starts: 1, startFailures: 5, startFailuresWithoutCard: 1 },
  });
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1024);
  // Another card's history grows the totals, not the summary.
  for (let i = 0; i < 500; i++) f.at("2026-01-02T13:00:00.000Z", "start", "provider_not_ready", "EXA-2");
  const grown = await f.summary();
  expect(grown.card).toEqual(result.card);
  expect(Buffer.byteLength(JSON.stringify(grown))).toBeLessThanOrEqual(1024);
});

it("keeps day boundaries and names every kind of gap", async () => {
  const f = await setup("2026-01-02T10:00:00.000Z");
  f.at("2026-01-02T23:59:59.999Z", "start", "host_error", "EXA-1");
  f.at("2026-01-03T00:00:00.000Z", "start", "checkout_error", "EXA-1");
  expect(await f.summary("2026-01-02")).toMatchObject({ incomplete: ["coverage_started_later"], card: { reasons: [{ reason: "host_error", count: 1 }] } });
  expect(await f.summary("2026-01-03")).toMatchObject({ incomplete: [], card: { startFailures: 1, reasons: [{ reason: "checkout_error", count: 1 }] } });
  expect(await f.summary("2026-01-04")).toMatchObject({ incomplete: [], card: { startFailures: 0, reasons: [], repeatedReasons: [], providerDecisions: { selected: 0, held: 0 } }, projectTotals: { starts: 0, startFailures: 0 } });
  // Details that differ from the daily totals, for example after a partial removal.
  f.db.prepare("DELETE FROM gate_refusal_events WHERE reason = 'checkout_error'").run();
  expect(await f.summary("2026-01-03")).toMatchObject({ incomplete: ["details_differ_from_totals"], card: { startFailures: 0 }, projectTotals: { startFailures: 1 } });
  vi.setSystemTime(new Date("2026-02-15T00:00:00.000Z"));
  expect((await f.summary("2026-01-03")).incomplete).toEqual(["raw_events_expired", "details_differ_from_totals"]);
  vi.setSystemTime(new Date("2026-09-01T00:00:00.000Z"));
  expect((await f.summary("2026-01-03")).incomplete).toEqual(["raw_events_expired", "totals_expired", "details_differ_from_totals"]);
});

it("reads old journal entries of a removed reason", async () => {
  const f = await setup();
  f.at("2026-01-02T12:00:00.000Z", "start", "missing_sections", "EXA-1");
  expect((await f.summary()).card.reasons).toEqual([{ reason: "missing_sections", count: 1 }]);
});

it("needs one project and a valid card key, and leaves report without --card as it was", async () => {
  const f = await setup();
  sample(f);
  const window = ["--from", "2026-01-02", "--to", "2026-01-02"];
  const card = ["--card", "EXA-1", ...window];
  expect(await f.run(card)).toMatchObject({ exitCode: 1, stderr: "Supply --project when no bb project context is available" });
  expect(JSON.parse((await f.run(card, { projectId: PROJECT })).stdout!).card.startFailures).toBe(3);
  expect(JSON.parse((await f.run([...card, "--project", "proj_other"], { projectId: PROJECT })).stdout!).card.startFailures).toBe(1);
  for (const [args, message] of [
    [["--card", "exa-1"], "Set --card to a card key such as EXA-1"],
    [["--card", ""], "Set --card to a card key such as EXA-1"],
    [["--card", "EXA-1", "--card", "EXA-2"], "Pass --card only once"],
    [["--card", "EXA-1", "--events"], "Pass either --card or --events"],
    [["--card", "EXA-1", "--from", "2026-01-03", "--to", "2026-01-02"], "from must be on or before to"],
  ] as const) {
    expect(await f.run([...args], { projectId: PROJECT })).toMatchObject({ exitCode: 1, stderr: expect.stringContaining(message) });
  }
  expect(await f.run(["--card", "EXA-1", "--project", "proj_absent"])).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("Unknown project") });
  // Without --card the report still covers every project, whatever the session's project is.
  const all = JSON.parse((await f.run(window, { projectId: PROJECT })).stdout!);
  expect(all).toEqual(await f.metrics.report({ from: "2026-01-02", to: "2026-01-02" }));
  expect(all.projects.map((project: { projectId: string }) => project.projectId)).toEqual([PROJECT, "proj_other"]);
});
