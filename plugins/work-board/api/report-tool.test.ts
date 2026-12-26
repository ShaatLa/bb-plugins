import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from ".";
import plugin from "../server";
import { REPORT_TOOL } from "./report-tool";

const lead = "thr_lead", manager = "thr_manager", other = "thr_other", helper = "thr_helper", child = "thr_child";
const parents: Record<string, string> = { [helper]: lead, [child]: manager };
const disposers: (() => unknown)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dispose of disposers.splice(0)) await dispose();
});

/** A card EXA-1 led by `lead`, a project manager, and stubbed delivery. `failing` threads reject their send. */
async function fixture({ hasLead = true } = {}) {
  const read = async ({ path }: { path: string }) => ({ path, content: await readFile(path, "utf8"), contentEncoding: "utf8" as const, sizeBytes: 0 });
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { files: { read } } });
  disposers.push(() => harness.dispose());
  const failing = new Set<string>(), delivered: string[] = [];
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: parents[threadId] ?? null, environmentId: null }));
  harness.sdk.stub("threads.queuedMessages.list", async () => []);
  harness.sdk.stub("threads.send", async ({ threadId }: { threadId: string }) => {
    if (failing.has(threadId)) throw Object.assign(new Error("refused"), { status: 400 });
    delivered.push(threadId);
  });
  await plugin(bb);
  const cli = (threadId: string, ...argv: string[]) => harness.runCli(argv, { threadId });
  const ok = async (...argv: string[]) => {
    const result = await harness.runCli(argv);
    expect(result, result.stderr).toMatchObject({ exitCode: 0 });
    return result.stdout;
  };
  await ok("project", "create", "--name", "Example", "--prefix", "EXA");
  await ok("create", "--project", "EXA", "--title", "Card");
  const db = bb.storage.database();
  const { tasks } = createStore(bb);
  const task = tasks.getTaskByKey("EXA-1")!;
  db.prepare("INSERT INTO attention_manager(tracker_id,manager,changed_at) VALUES (?,?,?)").run(task.projectId, manager, new Date().toISOString());
  if (hasLead) db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role) VALUES ('link',?,?,'p','lead','idle','2026-01-01','2026-01-01','lead')").run(task.id, lead);
  const route = async (kind: string, value: string) => {
    await ok("config", "set", `reportWhen.${kind}`, "Send it.", "--project", "EXA");
    await ok("config", "set", `reportTypes.${kind}`, value, "--project", "EXA");
  };
  const tool = async (threadId: string, input: Record<string, unknown>) => {
    const result = await harness.callAgentTool(REPORT_TOOL, { key: "EXA-1", ...input }, { threadId } as never);
    return typeof result === "string"
      ? { isError: false, text: result, value: JSON.parse(result) as Record<string, any> }
      : { isError: true, text: (result as { content: { text: string }[] }).content[0]!.text, value: {} as Record<string, any> };
  };
  const row = () => db.prepare<[string], { progress_note: string | null; progress_kind: string | null; pending_report_id: string | null; progress_revision: number }>(
    "SELECT progress_note,progress_kind,pending_report_id,progress_revision FROM tasks WHERE id=?").get(task.id)!;
  const journal = () => db.prepare<[], Record<string, unknown>>("SELECT report_id,sender,kind,incident,route,target_role,target_thread,mode,outcome,reason FROM report_delivery_log ORDER BY id").all();
  const sends = () => harness.sdk.callsTo("threads.send");
  /** Each committed Current state write of a report publishes the card once. */
  const stateWrites = () => harness.realtimeSignals.filter(signal => signal.channel === "tasks:changed").length;
  /** What a report leaves behind, without the random ids. */
  const effects = () => ({
    state: { ...row(), pending_report_id: row().pending_report_id !== null, updatedBy: tasks.getTask(task.id)!.progressUpdatedBy },
    journal: journal().map(({ report_id: _, ...entry }) => entry),
    sends: sends(),
  });
  return { bb, harness, db, tasks, task, cli, ok, route, tool, row, journal, sends, stateWrites, effects, failing, delivered };
}

describe("work_board_report", () => {
  it.each([
    ["lead to manager", { kind: "ready-close", body: "Done; CI is green." }, ["--kind", "ready-close", "--body", "Done; CI is green."], lead],
    ["blocker", { kind: "blocker", need: "Grant access.", body: "Blocked." }, ["--kind", "blocker", "--need", "Grant access.", "--body", "Blocked."], other],
    ["incident", { incident: true, body: "Disk is full." }, ["--incident", "--body", "Disk is full."], lead],
    ["over 4 KB", { kind: "ready", body: "x".repeat(5000) }, ["--kind", "ready", "--body", "x".repeat(5000)], other],
    ["child session", { kind: "ready", body: "Done." }, ["--kind", "ready", "--body", "Done."], child],
  ])("leaves the same state, deliveries and journal as the CLI: %s", async (_, input, argv, sender) => {
    const viaCli = await fixture(), viaTool = await fixture();
    for (const f of [viaCli, viaTool]) await f.route("ready-close", "manager");
    const before = viaTool.stateWrites();
    const command = await viaCli.cli(sender, "report", "EXA-1", ...argv, "--json");
    expect(command.exitCode, command.stderr).toBe(0);
    const result = await viaTool.tool(sender, input);
    expect(result.isError, result.text).toBe(false);
    expect(viaTool.effects()).toEqual(viaCli.effects());
    const expected = JSON.parse(command.stdout);
    expect(result.value).toEqual({ accepted: true, complete: true, stateUpdated: expected.stateUpdated, attached: expected.attached, receipts: expected.receipts, warnings: expected.warnings });
    expect(result.value.attached).toBe(sender === child);
    if (input.body.length > 4096) {
      expect(viaTool.row().progress_note).toContain("the full report went to @thread:");
      // The delivery pointer is a second write of the same report, not a second report.
      expect(viaTool.stateWrites() - before - (sender === child ? 1 : 0)).toBe(2);
      expect(new Set(viaTool.journal().map(entry => entry.report_id)).size).toBe(1);
    }
    if (sender === lead) expect(result.value.receipts).toMatchObject([{ role: "manager", outcome: "sent" }]);
  });

  it("leaves the lead's Current state to a helper's report", async () => {
    const f = await fixture();
    await f.tool(lead, { kind: "ready", body: "Lead state." });
    const state = f.row();
    const result = await f.tool(helper, { kind: "ready", body: "Helper result." });
    expect(result.value).toMatchObject({ stateUpdated: false, attached: false, receipts: [{ role: "lead", threadId: lead, outcome: "sent" }] });
    expect(f.row()).toEqual(state);
  });

  it("accepts a lower-case key and a card id", async () => {
    const f = await fixture();
    for (const key of ["exa-1", f.task.id]) expect((await f.tool(lead, { key, kind: "ready", body: "Done." })).value.accepted).toBe(true);
  });

  it("reports delivery switched off", async () => {
    const f = await fixture();
    await f.route("ready", "none");
    const result = await f.tool(other, { kind: "ready", body: "Done." });
    expect(result.value).toMatchObject({ complete: true, stateUpdated: true, receipts: [{ role: "none", threadId: null, outcome: "suppressed", reason: "policy_none" }] });
    expect(result.value.note).toBeUndefined();
    expect(f.sends()).toEqual([]);
  });

  it("reports a missing recipient as a saved report", async () => {
    const f = await fixture({ hasLead: false });
    const result = await f.tool(other, { kind: "ready", body: "Done." });
    expect(result.isError).toBe(false);
    expect(result.value).toMatchObject({ complete: true, stateUpdated: true, receipts: [{ role: "lead", threadId: null, outcome: "failed", reason: "missing_recipient" }] });
    expect(result.value.note).toContain("Do not repeat");
    expect(f.sends()).toEqual([]);
  });

  it("records once and sends once to each recipient when one send fails", async () => {
    const f = await fixture();
    await f.route("handoff", "both");
    f.failing.add(manager);
    const before = f.stateWrites();
    const result = await f.tool(other, { kind: "handoff", body: "Done." });
    expect(result.isError).toBe(false);
    expect(result.value.receipts).toEqual([
      { role: "lead", threadId: lead, outcome: "sent", reason: "delivered" },
      { role: "manager", threadId: manager, outcome: "failed", reason: "send_failed" },
    ]);
    expect(result.value.note).toContain("Do not repeat");
    expect(f.delivered).toEqual([lead]);
    expect(f.sends()).toHaveLength(2);
    expect(f.stateWrites() - before).toBe(1);
    expect(f.journal()).toMatchObject([{ target_role: "lead", outcome: "sent" }, { target_role: "manager", outcome: "failed" }]);
  });

  it("answers with what is saved when publishing fails right after the state commit", async () => {
    const f = await fixture();
    vi.spyOn(f.bb.realtime, "publish").mockImplementationOnce(() => { throw new Error("publish failed"); });
    const result = await f.tool(lead, { kind: "ready", body: "Done." });
    expect(result.isError).toBe(false);
    expect(result.value).toMatchObject({ accepted: true, complete: false, stateUpdated: true, receipts: [], error: "publish failed" });
    expect(result.value.note).toContain("report-log EXA-1");
    expect(f.row().progress_note).toContain("Done.");
  });

  it("keeps the receipt of a send when a later step fails", async () => {
    const f = await fixture();
    // The first publication follows the state save, the second the delivery pointer.
    vi.spyOn(f.bb.realtime, "publish").mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error("publish failed"); });
    const result = await f.tool(other, { kind: "ready", body: "x".repeat(5000) });
    expect(result.value).toMatchObject({ complete: false, stateUpdated: true, receipts: [{ role: "lead", threadId: lead, outcome: "sent" }] });
    expect(f.delivered).toEqual([lead]);
  });

  it.each<[string, Record<string, unknown>, string[], string]>([
    ["unknown type", { kind: "nope", body: "x" }, ["--kind", "nope", "--body", "x"], "Unknown report type: nope"],
    ["incident as a type", { kind: "incident", body: "x" }, ["--kind", "incident", "--body", "x"], "incident is reserved"],
    ["blank body", { kind: "ready", body: "  " }, ["--kind", "ready", "--body", "  "], "eport body must not be blank"],
    ["secret", { kind: "ready", body: `ghp_${"a".repeat(36)}` }, ["--kind", "ready", "--body", `ghp_${"a".repeat(36)}`], "report body"],
    ["question without need", { kind: "question", body: "x" }, ["--kind", "question", "--body", "x"], "needs --need"],
    ["blocker without need", { kind: "blocker", body: "x", need: "none" }, ["--kind", "blocker", "--body", "x", "--need", "none"], "must ask the recipient"],
    ["kind and incident", { kind: "ready", incident: true, body: "x" }, ["--kind", "ready", "--incident", "--body", "x"], ""],
    ["neither kind nor incident", { body: "x" }, ["--body", "x"], ""],
  ])("refuses like the CLI: %s", async (_, input, argv, message) => {
    const f = await fixture();
    const command = await f.cli(lead, "report", "EXA-1", ...argv);
    const result = await f.tool(lead, input);
    expect(command.exitCode).not.toBe(0);
    expect(command.stderr).toContain(message);
    expect(result.isError).toBe(true);
    expect(result.text).toContain(message);
    expect(result.text).toContain("nothing was recorded");
    expect(f.journal()).toEqual([]);
    expect(f.row().progress_note).toBeNull();
  });

  it("refuses a question while the reporter's own owner question is open, an unknown card and no calling thread", async () => {
    const f = await fixture();
    expect((await f.cli(lead, "question", "add", "EXA-1", "--prompt", "Ship it?", "--option", "Yes", "--option", "No")).exitCode).toBe(0);
    const command = await f.cli(lead, "report", "EXA-1", "--kind", "question", "--need", "Decide.", "--body", "x");
    const result = await f.tool(lead, { kind: "question", need: "Decide.", body: "x" });
    for (const text of [command.stderr, result.text]) expect(text).toContain("own owner question");
    expect((await f.tool(lead, { key: "EXA-9", kind: "ready", body: "x" })).text).toContain("Card EXA-9 was not found");
    expect((await f.tool("", { kind: "ready", body: "x" })).text).toContain("No calling thread");
    expect(f.journal()).toEqual([]);
  });

  it("measures the CLI and the tool on the same scenarios", async () => {
    const dir = await mkdtemp(join(tmpdir(), "report-measure-"));
    disposers.push(() => rm(dir, { recursive: true, force: true }));
    type Input = { kind: string; body: string; need?: string };
    const body = "Plan approved; the executor started. Next: review of the commit.";
    const scenarios: { name: string; sender: string; failing?: string; calls: Input[] }[] = [
      { name: "working", sender: lead, calls: [{ kind: "working", body }] },
      { name: "ready-close", sender: lead, calls: [{ kind: "ready-close", body }] },
      { name: "two recipients, one fails", sender: other, failing: manager, calls: [{ kind: "handoff", body }] },
      { name: "missing need, then retry", sender: other, calls: [{ kind: "blocker", body }, { kind: "blocker", body, need: "Grant access." }] },
    ];
    const table: Record<string, string | number>[] = [];
    let schemaBytes = 0;
    const measure = async (name: string, path: "cli --body-file" | "cli --body" | "tool", sender: string, calls: Input[], failing?: string) => {
      const f = await fixture();
      await f.route("working", "none");
      await f.route("ready-close", "manager");
      await f.route("handoff", "both");
      if (failing) f.failing.add(failing);
      const registered = f.harness.registrations.agentTools.find(entry => entry.name === REPORT_TOOL)!;
      schemaBytes = Buffer.byteLength(JSON.stringify({ name: registered.name, description: registered.description, inputSchema: registered.inputSchema }));
      const before = f.stateWrites();
      let preparation = 0, cliCalls = 0, toolCalls = 0, bytes = 0;
      for (const call of calls) {
        if (path === "tool") {
          toolCalls++;
          bytes += Buffer.byteLength((await f.tool(sender, call)).text);
          continue;
        }
        const argv = ["report", "EXA-1", "--kind", call.kind, ...(call.need ? ["--need", call.need] : [])];
        if (path === "cli --body") argv.push("--body", call.body);
        else {
          const file = join(dir, "report.md");
          await writeFile(file, call.body);
          preparation++;
          argv.push("--body-file", file);
        }
        cliCalls++;
        const result = await f.cli(sender, ...argv);
        bytes += Buffer.byteLength(result.stdout + result.stderr);
      }
      const reports = new Set(f.journal().map(entry => entry.report_id)).size;
      table.push({
        scenario: name, path, preparation, cliCalls, toolCalls, reportSaves: reports,
        pointerUpdates: f.stateWrites() - before - reports, sendAttempts: f.sends().length, delivered: f.delivered.length, responseBytes: bytes,
      });
    };
    for (const path of ["cli --body-file", "cli --body", "tool"] as const)
      for (const scenario of scenarios) await measure(scenario.name, path, scenario.sender, scenario.calls, scenario.failing);
    // Either path: repeating a partly failed report records it again and reaches the successful recipient twice.
    const partial = scenarios[2]!;
    await measure("blind repeat (duplicate risk)", "tool", partial.sender, [...partial.calls, ...partial.calls], partial.failing);

    process.stdout.write(`\n${[Object.keys(table[0]!), ...table.map(Object.values)].map(cells => `| ${cells.join(" | ")} |`).join("\n")}\ntool schema bytes: ${schemaBytes}\n`);
    const counts = table.map(({ responseBytes: _, scenario, path, ...numbers }) => [scenario, path, ...Object.values(numbers)].join(" "));
    // scenario, path, preparation, CLI calls, tool calls, report saves, pointer updates, send attempts, delivered
    expect(counts).toEqual([
      "working cli --body-file 1 1 0 1 0 0 0",
      "ready-close cli --body-file 1 1 0 1 0 1 1",
      "two recipients, one fails cli --body-file 1 1 0 1 0 2 1",
      "missing need, then retry cli --body-file 2 2 0 1 0 1 1",
      "working cli --body 0 1 0 1 0 0 0",
      "ready-close cli --body 0 1 0 1 0 1 1",
      "two recipients, one fails cli --body 0 1 0 1 0 2 1",
      "missing need, then retry cli --body 0 2 0 1 0 1 1",
      "working tool 0 0 1 1 0 0 0",
      "ready-close tool 0 0 1 1 0 1 1",
      "two recipients, one fails tool 0 0 1 1 0 2 1",
      "missing need, then retry tool 0 0 2 1 0 1 1",
      "blind repeat (duplicate risk) tool 0 0 2 2 0 4 2",
    ]);
  });
});
