// The comparison of `explain` and `placement --summary` with reading `log`, `status` and `placement` by hand, on one
// synthetic journal with known answers and a frozen clock. Without SLOTS_COMPARE_CMD it checks the known answers.
//
// Run one command and record what it cost:
//   SLOTS_COMPARE_CMD="slots explain use-101 --json" SLOTS_COMPARE_CALLS=calls.jsonl npx vitest run compare.measure.test.ts --silent=false
// Each run appends {command, exitCode, outputBytes, journalBytes} to the calls file and prints the answer.
// The window of the placement questions: --since 2026-11-01T00:00:00Z --until 2026-11-08T00:00:00Z (projects proj_a, proj_b).
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import { appendFile, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "./server.js";
import { DiskStore } from "./runtime.js";
import type { AuditEvent, ExplainReport, PlacementBrief } from "./contract.js";

const NOW = Date.parse("2026-11-08T00:00:00Z");
const DAY = 86_400_000;
const WINDOW = ["--since", "2026-11-01T00:00:00Z", "--until", "2026-11-08T00:00:00Z"];
const REMOTE = "host_other";
/** The failed attempt use-101 ends before it and its retry use-102 starts after it. */
const MIDNIGHT = NOW - 2 * DAY;

/** A week on two machines: ordinary runs, then three remote failures with local retries, one of them across midnight behind 1,001 other records. */
function journal(): AuditEvent[] {
  let seq = 0;
  const events: AuditEvent[] = [];
  const add = (at: number, type: AuditEvent["type"], extra: Partial<AuditEvent>) => events.push({ seq: ++seq, at, type, pool: "heavy", threadId: "a", ...extra });
  const run = (number: number, at: number, ms: number, extra: Partial<AuditEvent>, ended: Partial<AuditEvent> | null = { outcome: "exit:0" }) => {
    const useId = `use-${number}`, hostId = extra.hostId ?? "local";
    add(at, "place", { useId, leaseId: `lease-${number}`, hostId, timed: true, placement: hostId === "local" ? "local" : "remote", placeReason: "preferred", commandName: "npm", ...extra });
    if (ended) add(at + ms, "place-end", { useId, leaseId: `lease-${number}`, hostId, ...ended });
  };
  // 40 runs a day: a third here, the rest on the other machine; every seventh local one was avoidable.
  for (let day = 0; day < 7; day++) for (let i = 0; i < 40; i++) {
    const local = i % 3 === 0;
    run(1000 + day * 40 + i, NOW - (7 - day) * DAY + 3_600_000 + i * 600_000, 60_000 + i * 1000, {
      ...(local ? { placeReason: i % 7 === 0 ? "direct" : "project", ...(i % 7 === 0 ? { avoidable: true as const } : {}) } : { hostId: REMOTE }),
      ...(i % 5 === 4 ? {} : { projectId: i % 2 ? "proj_a" : "proj_b" }),
    });
  }
  const failed = (number: number, at: number, setupStep: AuditEvent["setupStep"], setupError: string, result: string | null, retryAfter = 40_000) => {
    run(number, at, 30_000, { hostId: REMOTE, projectId: "proj_a" }, { outcome: "setup-failed", setupStep, setupError });
    run(number + 1, at + retryAfter, 90_000, { placeReason: "setup-failed", retryOf: `use-${number}`, projectId: "proj_a", avoidable: true }, result === null ? null : { outcome: result });
  };
  failed(101, MIDNIGHT - 60_000, "upload", "transfer-timeout", "exit:0", 61_000);
  for (let i = 0; i < 1001; i++) add(MIDNIGHT - 25_000 + i * 20, "grant", { hostId: "local", leaseId: `lease-${i}` });
  failed(201, NOW - 5 * 3_600_000, "dependencies", "dependency-install", "exit:1");
  failed(301, NOW - 3_600_000, "mirror-init", "mirror-locked", null);
  return events.sort((a, b) => a.at - b.at || a.seq - b.seq);
}

async function open() {
  const dir = await mkdtemp(join(tmpdir(), "slots-compare-"));
  for (const event of journal()) await appendFile(join(dir, `${new Date(event.at).toISOString().slice(0, 10)}.jsonl`), JSON.stringify(event) + "\n");
  let journalBytes = 0;
  const store = new DiskStore(dir);
  // Every journal read scans whole the retained files of the days from its `since` on.
  const scanned = async (since = 0) => { for (const name of await readdir(dir)) if (name.endsWith(".jsonl") && Date.parse(name.slice(0, 10)) + DAY > since) journalBytes += (await stat(join(dir, name))).size; };
  const logs = store.logs.bind(store), read = store.read.bind(store);
  store.logs = async (...args) => { await scanned(args[0]); return logs(...args); };
  store.read = async (...args) => { await scanned(args[2]?.since); return read(...args); };
  const host = createFakePluginHost({ pluginId: "slots", agentSkillIds: ["slots"], sdk: {
    system: { config: async () => ({ primaryHostId: "local" }) },
    hosts: { get: async () => ({ ...makeHostResponse({ id: "local", name: "Work laptop" }), connectMachineId: null, threadStorageRootPath: null }) },
    projects: { list: async () => ["proj_a", "proj_b"].map(id => ({ id })) as never },
  } });
  const { invoke } = await register(host.bb, { now: () => NOW, store, cores: () => 18, totalMemory: () => 64 * 1024 ** 3,
    metrics: async () => ({ memFreePct: 75, load1: 1 }), diskFree: async () => null });
  // Initialize first, as an installed server is, so only the command's own reads are counted.
  await invoke("status", {});
  journalBytes = 0;
  const cli = async (...args: string[]) => {
    const result = await host.harness.behavior.runCli(args);
    return { exitCode: result.exitCode, stdout: result.stdout ?? "" };
  };
  return { cli, journalBytes: () => journalBytes, close: async () => { await host.harness.lifecycle.dispose(); await rm(dir, { recursive: true, force: true }); } };
}

const command = process.env.SLOTS_COMPARE_CMD;
// The CLI resolves `--since 168h` against the wall clock, so it is frozen along with the server's.
beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW); });
afterAll(() => { vi.useRealTimers(); });

it.skipIf(!command)("runs one command of the comparison", async () => {
  const h = await open();
  try {
    const args = command!.trim().split(/\s+/).filter((part, i) => !(i === 0 && part === "bb"));
    if (args.shift() !== "slots" || !["explain", "log", "status", "placement"].includes(args[0]!)) throw new Error("Use `slots explain|log|status|placement …`");
    const result = await h.cli(...args);
    const call = { command, exitCode: result.exitCode, outputBytes: Buffer.byteLength(result.stdout), journalBytes: h.journalBytes() };
    if (process.env.SLOTS_COMPARE_CALLS) await appendFile(process.env.SLOTS_COMPARE_CALLS, JSON.stringify(call) + "\n");
    process.stdout.write(`${result.stdout}\n`);
  } finally { await h.close(); }
});

it.skipIf(command)("answers the comparison questions in one call each", async () => {
  // The pair the comparison is about: opposite sides of midnight, 1,001 records between the failure and the retry.
  const events = journal(), of = (useId: string, type: AuditEvent["type"]) => events.findIndex(e => e.useId === useId && e.type === type);
  const failure = of("use-101", "place-end"), retry = of("use-102", "place");
  expect(events[failure]!.at).toBeLessThan(MIDNIGHT);
  expect(events[retry]!.at).toBeGreaterThan(MIDNIGHT);
  expect(retry - failure - 1).toBe(1001);
  const h = await open();
  try {
    const data = async <T>(...args: string[]) => (JSON.parse((await h.cli(...args, "--json")).stdout) as { data: T }).data;
    for (const [asked, step, error, result] of [[102, "upload", "transfer-timeout", "exit:0"], [201, "dependencies", "dependency-install", "exit:1"], [301, "mirror-init", "mirror-locked", "unknown"]] as const) {
      const first = asked === 102 ? 101 : asked;
      expect((await data<ExplainReport>("explain", `use-${asked}`)).attempts).toMatchObject([
        { useId: `use-${first}`, host: REMOTE, outcome: "setup-failed", setupStep: step, setupError: error },
        { useId: `use-${first + 1}`, host: "local", retryOf: `use-${first}`, outcome: result }]);
    }
    for (const project of [[], ["--project", "proj_a"]]) {
      const brief = await data<PlacementBrief>("placement", "--summary", ...WINDOW, ...project);
      // Per day 14 local runs, 2 of them avoidable (proj_a: 5 and 1), plus the three local retries of proj_a.
      expect(brief.local).toEqual(project.length ? { avoidable: 10, runs: 38, share: 10 / 38 } : { avoidable: 17, runs: 101, share: 17 / 101 });
    }
    // The same question by hand: the last 1,000 events no longer hold the failed attempt of the pair across midnight.
    const log = await data<{ events: AuditEvent[] }>("log", "--since", "2026-11-05T00:00:00Z", "--limit", "1000");
    expect(log.events.some(e => e.useId === "use-101")).toBe(false);
  } finally { await h.close(); }
});
