import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../server";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});
const RECAP = "You get one table.\n\nOut of scope: the UI.\n\nAssumption: the data is small.";
const AUTHOR = "thr_author";

async function setup() {
  const { bb, harness } = createFakePluginHost({
    pluginId: "work-board",
    sdk: { threads: { get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }), send: async () => ({ delivery: "queued", queuedMessage: { id: "queued_example" } }) } },
  });
  disposers.push(() => harness.dispose());
  await plugin(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  const db = bb.storage.database();
  db.prepare("UPDATE projects SET planning = 'optional', strict_planning = 'on', overview = 'on'").run();
  await harness.runCli(["create", "--project", "EXA", "--title", "Planned work"]);
  const taskId = (JSON.parse((await harness.runCli(["show", "EXA-1", "--json"])).stdout) as { task: { id: string } }).task.id;
  const run = (args: string[], threadId?: string) => harness.runCli(args, threadId ? { threadId } : undefined);
  await run(["plan", "set", "EXA-1", "--body", "# Plan\n\nSteps.", "--base-version", "0", "--summary", "Plan"], AUTHOR);
  await run(["plan", "recap", "EXA-1", "--body", RECAP], AUTHOR);
  const note = async (input: Record<string, unknown>) =>
    ((await harness.callRpc("createRecapNote", { taskId, kind: "comment", exact: "one table", prefix: "You get ", suffix: ".", revision: 1, body: "Why one?", ...input } as never)) as { note: { id: string } }).note;
  /** The send is part of the owner's decision; this fixture marks notes sent the way that decision does. */
  const markSent = (ids: string[], revision = 1) => db.prepare(`UPDATE task_recap_notes SET state = 'sent', sent_in_revision = ?, sent_at = '2026-01-01T00:00:00.000Z' WHERE id IN (${ids.map(() => "?").join(",")})`).run(revision, ...ids);
  return { run, note, markSent, taskId };
}

describe("plan recap-notes / recap-reply", () => {
  it("lists the sent notes in Overview order, and every note with --all", async () => {
    const { run, note, markSent } = await setup();
    const late = await note({ exact: "the data is small", prefix: "Assumption: ", suffix: ".", body: "Small how?" });
    const early = await note({ kind: "remove", exact: "the UI", prefix: "Out of scope: ", suffix: ".", body: "" });
    const draft = await note({ body: "Still drafting" });
    expect((await run(["plan", "recap-notes", "EXA-1"])).stdout).toContain("has no open notes");
    markSent([late.id, early.id]);
    const open = (await run(["plan", "recap-notes", "EXA-1"])).stdout;
    expect(open.indexOf("R2 · Remove")).toBeLessThan(open.indexOf("R1 · Comment"));
    expect(open).toContain("> the UI");
    expect(open).toContain("bb work-board plan recap-reply EXA-1 R1");
    expect(open).not.toContain("Still drafting");
    const all = JSON.parse((await run(["plan", "recap-notes", "EXA-1", "--all", "--json"])).stdout);
    expect(all.notes.map((entry: { number: number; state: string; placement: string }) => `R${entry.number}:${entry.state}:${entry.placement}`)).toEqual(["R3:draft:anchored", "R2:sent:anchored", "R1:sent:anchored"]);
    void draft;
  });

  it("prints a quote and a text longer than the notification limits whole, with the same content in JSON", async () => {
    const { run, note, markSent } = await setup();
    const sentence = `Long passage ${"w ".repeat(180)}ends here`;
    await run(["plan", "recap", "EXA-1", "--body", `${RECAP}\n\n${sentence}.`], AUTHOR);
    const body = `API KEY ${"b".repeat(1800)} tail`;
    const made = await note({ exact: sentence, prefix: "", suffix: ".", revision: 2, body });
    markSent([made.id], 2);
    const text = (await run(["plan", "recap-notes", "EXA-1"])).stdout;
    expect(text).toContain(`> ${sentence}`);
    expect(text).toContain(body);
    expect(text).not.toContain("cut;");
    const json = JSON.parse((await run(["plan", "recap-notes", "EXA-1", "--json"])).stdout);
    expect(json.notes[0]).toMatchObject({ exact: sentence, body });
  });

  it("answers a note as a session, never as the owner, and reports an unknown number", async () => {
    const { run, note, markSent } = await setup();
    const sent = await note({});
    markSent([sent.id]);
    const bad = await run(["plan", "recap-reply", "EXA-1", "X1", "--body", "ok"], AUTHOR);
    expect(bad).toMatchObject({ exitCode: expect.any(Number) });
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stderr).toContain("not an Overview note number");
    const owner = await run(["plan", "recap-reply", "EXA-1", "R1", "--body", "ok"]);
    expect(owner.exitCode).not.toBe(0);
    const done = await run(["plan", "recap-reply", "EXA-1", "r1", "--body", "Shortened.", "--addressed"], AUTHOR);
    expect(done).toMatchObject({ exitCode: 0 });
    expect(done.stdout).toContain("R1 answered · addressed in r1");
    const detail = (await run(["plan", "recap-notes", "EXA-1"])).stdout;
    expect(detail).toContain("addressed in r1");
    expect(detail).toContain("Reply from");
    expect(detail).toContain("Shortened.");
    const none = await run(["plan", "recap-reply", "EXA-1", "R9", "--body", "x"], AUTHOR);
    expect(none.exitCode).not.toBe(0);
    expect(none.stderr).toContain("no Overview note R9");
  });
});
