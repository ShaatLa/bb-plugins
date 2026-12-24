import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { isUtf8 } from "node:buffer";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../server";

const directories: string[] = [];
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const filesSdk = {
  read: async ({ path }: { path: string }) => {
    const stats = await stat(path).catch(() => null);
    if (!stats?.isFile()) throw new Error(`Path does not exist: ${path}`);
    const contents = await readFile(path);
    const contentEncoding = isUtf8(contents) ? "utf8" : "base64";
    return { path, content: contents.toString(contentEncoding), contentEncoding, sizeBytes: stats.size };
  },
};

const PLAN = ["# Plan", "", "## Steps 1–4", "- first", "- second", "", "## Risks", "None.", ""].join("\n");

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "plan-cli-"));
  directories.push(dir);
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { files: filesSdk as never, threads: { get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }) } } });
  disposers.push(() => harness.dispose());
  await plugin(bb);
  await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
  // Planning is the owner's setting (the CLI refuses to write it), so the fixture sets it directly.
  bb.storage.database().prepare("UPDATE projects SET planning = 'optional'").run();
  await harness.runCli(["create", "--project", "EXA", "--title", "Planned work"]);
  const file = async (name: string, content: string) => {
    const path = join(dir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    return path;
  };
  const run = (args: string[], threadId?: string) => harness.runCli(args, { cwd: dir, ...(threadId ? { threadId } : {}) });
  const ok = async (args: string[], threadId?: string) => {
    const result = await run(args, threadId);
    expect(result, result.stderr).toMatchObject({ exitCode: 0, stderr: "" });
    return result.stdout;
  };
  return { bb, harness, dir, file, run, ok };
}

describe("bb work-board plan", () => {
  it("creates the first version from a file and shows header, base version and body", async () => {
    const { file, ok, run } = await setup();
    const missing = await run(["plan", "show", "EXA-1"]);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain("has no plan yet");
    expect(JSON.parse(await ok(["plan", "show", "EXA-1", "--json"]))).toEqual({ plan: null });

    const path = await file("plan.md", PLAN);
    const saved = await ok(["plan", "set", "EXA-1", "--file", path, "--base-version", "0", "--summary", "Initial plan"], "thr_example");
    expect(saved).toContain("EXA-1 plan saved as v1");
    expect(saved).toContain("Next edit: --base-version 1");

    const shown = await ok(["plan", "show", "EXA-1"]);
    expect(shown.split("\n").slice(0, 2)).toEqual([
      expect.stringMatching(/^Plan v1 · draft · updated \S+ by agent \(thr_example\)$/),
      "Next edit: --base-version 1",
    ]);
    expect(shown.endsWith(`\n\n${PLAN}`)).toBe(true);

    const section = await ok(["plan", "show", "EXA-1", "--section", "Steps 1–4"]);
    expect(section).toContain("Section: Steps 1–4");
    expect(section.endsWith("## Steps 1–4\n- first\n- second")).toBe(true);
    const json = JSON.parse(await ok(["plan", "show", "EXA-1", "--json"]));
    expect(json).toMatchObject({ taskKey: "EXA-1", plan: { version: 1, state: "draft", updatedBy: { kind: "agent", threadId: "thr_example" } }, body: PLAN, section: null });
    const unknown = await run(["plan", "show", "EXA-1", "--section", "Nope"]);
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr).toContain("Available headings");
    expect(unknown.stderr).toContain("Plan > Steps 1–4");
  });

  describe("plan edit --edits-file", () => {
    const edits = [
      { op: "section", section: "Steps 1–4", body: "## Steps 1–4\n- only\n" },
      { op: "fragment", find: "None.", replace: "Low." },
    ];
    const args = (path: string, base = "1", extra: string[] = []) => ["plan", "edit", "EXA-1", "--edits-file", path, "--base-version", base, "--summary", "One round", ...extra];

    it("saves several edits as one version, in the log and the history with one summary", async () => {
      const { file, ok } = await setup();
      await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial plan"]);
      const saved = await ok(args(await file("edits.json", JSON.stringify(edits)), "1", ["--json"]));
      expect(JSON.parse(saved)).toMatchObject({ plan: { version: 2, state: "draft" }, version: { version: 2, op: "replace", target: null, summary: "One round", added: 2, removed: 3 } });
      expect((await ok(["plan", "show", "EXA-1"])).endsWith("## Steps 1–4\n- only\n\n## Risks\nLow.\n")).toBe(true);
      const log = JSON.parse(await ok(["plan", "log", "EXA-1", "--json"])).versions;
      expect(log).toHaveLength(2);
      expect(await ok(["plan", "diff", "EXA-1"])).toContain("+2 −3 lines");
      expect(await ok(["plan", "edit", "EXA-1", "--edits-file", await file("again.json", JSON.stringify([{ op: "fragment", find: "Low.", replace: "Lower." }])), "--base-version", "2", "--summary", "Again"])).toContain("saved as v3");
    });

    it("refuses a bad manifest before anything is sent, and names the edit", async () => {
      const { file, run, ok } = await setup();
      await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial plan"]);
      const refuse = async (text: string) => {
        const result = await run(args(await file("bad.json", text)));
        expect(result.exitCode).toBe(1);
        return result.stderr;
      };
      expect(await refuse("{")).toContain("not valid JSON");
      expect(await refuse("{}")).toContain("array of 1-32 edits");
      expect(await refuse("[]")).toContain("array of 1-32 edits");
      expect(await refuse(JSON.stringify(Array.from({ length: 33 }, () => edits[1])))).toContain("array of 1-32 edits");
      expect(await refuse(JSON.stringify([edits[1], { ...edits[1], extra: 1 }]))).toContain("edit 2:");
      expect(await refuse(JSON.stringify([{ op: "restore", restoreVersion: 1 }]))).toContain("edit 1:");
      expect(await refuse(JSON.stringify([{ op: "fragment", find: "a".repeat(512 * 1024), replace: "" }]))).toContain("exceeds 512 KiB");
      expect(await refuse(JSON.stringify([edits[0], { op: "fragment", find: "Missing", replace: "x" }]))).toMatch(/Edit 2 of 2 \(fragment\).*0 matches.*Nothing was saved/s);
      expect(JSON.parse(await ok(["plan", "show", "EXA-1", "--json"])).plan.version).toBe(1);
    });

    it("reports a malformed manifest or an unknown field without echoing any of its text", async () => {
      const { file, run, ok } = await setup();
      await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial plan"]);
      const word = "zz_draft_marker";
      const texts = [`{"find": "${word}`, `[{"op":"fragment","find":"a","replace":"b","${word}":1}]`, `[{"op":"${word}"}]`, `[{"op":"fragment","find":"a","replace":"b"},{"op":"${word}","${word}":"${word}"}]`, `${word}`];
      for (const text of texts) {
        const result = await run(args(await file("bad.json", text)));
        expect(result.exitCode).toBe(1);
        expect(result.stderr + result.stdout).not.toContain(word);
        expect(result.stderr).toContain("--edits-file");
      }
      for (const key of ["constructor", "toString", "__proto__"]) {
        const result = await run(args(await file("own.json", `[{"op":"fragment","find":"a","replace":"b","${key}":1}]`)));
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("edit 1: Unknown field");
        expect(result.stderr).not.toContain(key);
      }
      expect((await run(args(await file("a.json", "{")))).stderr).toBe("--edits-file is not valid JSON\n");
      expect((await run(args(await file("b.json", `[{"op":"fragment","find":"a","replace":"b","${word}":1}]`)))).stderr).toContain("edit 1: Unknown field");
    });

    it("refuses the file combined with another edit input, a stale base and a task without a plan", async () => {
      const { file, run, ok } = await setup();
      const path = await file("edits.json", JSON.stringify(edits));
      const none = await run(args(path, "0"));
      expect(none.stderr).toContain("has no plan to edit");
      await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial plan"]);
      for (const extra of [["--section", "Risks"], ["--find-file", path], ["--replace-file", path], ["--file", path], ["--body", "x"]]) {
        const result = await run(args(path, "1", extra));
        expect(result.exitCode, extra.join(" ")).toBe(1);
      }
      expect((await run(args(path, "1", ["--file", path]))).stderr).toContain("do not combine it with --file");
      expect((await run(args(path, "0"))).stderr).toMatch(/current version is v1/);
      expect((await run(["plan", "edit", "EXA-1", "--base-version", "1", "--summary", "x"])).exitCode).toBe(1);
      expect(JSON.parse(await ok(["plan", "show", "EXA-1", "--json"])).plan.version).toBe(1);
    });
  });

  it("accepts --body, records a person author without a thread and rejects both inputs", async () => {
    const { ok, run, file } = await setup();
    await ok(["plan", "set", "EXA-1", "--body", "# Inline", "--base-version", "0", "--summary", "Inline"]);
    const log = JSON.parse(await ok(["plan", "log", "EXA-1", "--json"]));
    expect(log.versions[0].author).toEqual({ kind: "person", threadId: null, name: "cli" });
    const both = await run(["plan", "set", "EXA-1", "--body", "x", "--file", await file("a.md", "x"), "--base-version", "1", "--summary", "s"]);
    expect(both.exitCode).toBe(1);
  });

  it("edits one section and one fragment, refuses stale bases and prints the current version", async () => {
    const { file, ok, run } = await setup();
    await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial plan"]);

    const part = await file("part.md", "## Steps 1–4\n- only\n");
    expect(await ok(["plan", "edit", "EXA-1", "--section", "Steps 1–4", "--file", part, "--base-version", "1", "--summary", "Trim"])).toContain("saved as v2 · +1 −2 lines");
    expect((await ok(["plan", "show", "EXA-1"])).endsWith("## Steps 1–4\n- only\n\n## Risks\nNone.\n")).toBe(true);

    const find = await file("find.md", "None.");
    const replace = await file("replace.md", "Low.");
    expect(await ok(["plan", "edit", "EXA-1", "--find-file", find, "--replace-file", replace, "--base-version", "2", "--summary", "Rate"])).toContain("saved as v3");
    expect(await ok(["plan", "show", "EXA-1", "--section", "Risks"])).toContain("Low.");

    const stale = await run(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nNew", "--base-version", "2", "--summary", "Late"]);
    expect(stale.exitCode).toBe(1);
    expect(stale.stderr).toMatch(/current version is v3.*plan show EXA-1.*--base-version 3/s);

    const repeated = await run(["plan", "edit", "EXA-1", "--find-file", await file("hash.md", "#"), "--replace-file", replace, "--base-version", "3", "--summary", "Many"]);
    expect(repeated.exitCode).toBe(1);
    expect(repeated.stderr).toMatch(/matches/);
    const noChange = await run(["plan", "edit", "EXA-1", "--find-file", replace, "--replace-file", replace, "--base-version", "3", "--summary", "Same"]);
    expect(noChange.stderr).toContain("No change");

    const mixed = await run(["plan", "edit", "EXA-1", "--find-file", find, "--replace-file", replace, "--body", "x", "--base-version", "3", "--summary", "Mixed"]);
    expect(mixed.exitCode).toBe(1);
    const neither = await run(["plan", "edit", "EXA-1", "--section", "Risks", "--base-version", "3", "--summary", "Nothing"]);
    expect(neither.stderr).toContain("--section needs the new section");
    const noMode = await run(["plan", "edit", "EXA-1", "--base-version", "3", "--summary", "Nothing"]);
    expect(noMode.exitCode).toBe(1);
  });

  it("tolerates the trailing newline of fragment files and a section copied with its hashes", async () => {
    const { file, ok } = await setup();
    await ok(["plan", "set", "EXA-1", "--body", "# Plan\n\n## Notes\nlast line", "--base-version", "0", "--summary", "Initial"]);
    const find = await file("find.md", "last line\n");
    const replace = await file("replace.md", "final line\n");
    expect(await ok(["plan", "edit", "EXA-1", "--find-file", find, "--replace-file", replace, "--base-version", "1", "--summary", "Fragment"])).toContain("saved as v2");
    expect(await ok(["plan", "show", "EXA-1", "--section", "## Notes"])).toContain("## Notes\nfinal line");
  });

  it("restores a version, lists the log and diffs versions", async () => {
    const { ok, run } = await setup();
    await ok(["plan", "set", "EXA-1", "--body", "a\nb\n", "--base-version", "0", "--summary", "One"]);
    await ok(["plan", "set", "EXA-1", "--body", "a\nc\nd\n", "--base-version", "1", "--summary", "Two"], "thr_example");
    expect(await ok(["plan", "restore", "EXA-1", "--version", "1", "--base-version", "2", "--summary", "Undo"])).toContain("saved as v3");

    const log = await ok(["plan", "log", "EXA-1"]);
    expect(log).toMatch(/v1 .* cli .* create .* \+2 −0 lines .* One/);
    expect(log).toMatch(/v2 .* agent \(thr_example\) .* replace .* \+2 −1 lines .* Two/);
    expect(log).toMatch(/v3 .* restore v1 .* \+1 −2 lines .* Undo/);
    expect(JSON.parse(await ok(["plan", "log", "EXA-1", "--json"])).versions).toHaveLength(3);

    const diff = await ok(["plan", "diff", "EXA-1", "--from", "1", "--to", "2"]);
    expect(diff).toContain("EXA-1 plan v1 → v2 · +2 −1 lines");
    expect(diff).toContain("-b");
    expect(diff).toContain("+c");
    expect(await ok(["plan", "diff", "EXA-1"])).toContain("v2 → v3");
    expect(JSON.parse(await ok(["plan", "diff", "EXA-1", "--from", "0", "--to", "1", "--json"]))).toMatchObject({ from: 0, to: 1, added: 2, removed: 0 });
    expect((await run(["plan", "diff", "EXA-1", "--to", "9"])).stderr).toContain("does not exist");
    expect(await ok(["plan", "show", "EXA-1", "--version", "1"])).toContain("Showing historical v1");
  });

  it("submits the plan for review", async () => {
    const { ok, run } = await setup();
    expect((await run(["plan", "submit", "EXA-1", "--reviewer", "owner"])).stderr).toContain("no plan to submit");
    await ok(["plan", "set", "EXA-1", "--body", "# Plan", "--base-version", "0", "--summary", "Initial"]);
    // The first submit names its reviewer.
    expect((await run(["plan", "submit", "EXA-1"])).stderr).toContain("never submitted with a reviewer");
    expect((await run(["plan", "submit", "EXA-1", "--reviewer", "someone"])).stderr).toContain("--reviewer");
    expect(await ok(["plan", "submit", "EXA-1", "--reviewer", "owner"])).toBe("EXA-1 plan v1 submitted for review by the owner\nThe owner reviews it in the Plan tab");
    expect(await ok(["plan", "submit", "EXA-1"])).toBe("EXA-1 plan v1 is already in review by the owner; the wake was sent again\nThe owner reviews it in the Plan tab");
    expect(await ok(["plan", "show", "EXA-1"])).toContain("Plan v1 · in_review");
    const comments = JSON.parse(await ok(["comment", "list", "EXA-1", "--kind", "system", "--json"]));
    expect(JSON.stringify(comments)).toContain("Plan v1 submitted for review by the owner");
    // A repeat adds no new event.
    expect(JSON.stringify(comments).match(/submitted for review/g)).toHaveLength(1);
  });

  it("adds one plan line to show, and the full plan only with --with-plan", async () => {
    const { ok } = await setup();
    expect(await ok(["show", "EXA-1"])).toMatch(/^Plan\s+-$/m);
    expect(JSON.parse(await ok(["show", "EXA-1", "--json"])).plan).toBeNull();

    await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], "thr_example");
    await ok(["plan", "submit", "EXA-1", "--reviewer", "owner"]);
    const text = await ok(["show", "EXA-1"]);
    expect(text).toMatch(/^Plan\s+v1 · in_review · reviewer owner · bb work-board plan show EXA-1$/m);
    expect(text).toContain("Plan warning\nPlan v1 is in review (not approved): taking this card into work is not recommended until it is approved");
    expect(text).not.toContain("- first");
    const withPlan = await ok(["show", "EXA-1", "--with-plan"]);
    expect(withPlan).toContain("Plan v1 (in_review)\n# Plan");
    expect(withPlan.indexOf("Description\n")).toBeLessThan(withPlan.indexOf("Plan v1 (in_review)"));

    const json = JSON.parse(await ok(["show", "EXA-1", "--json"]));
    expect(json).toMatchObject({ planning: "optional", planWarning: expect.stringContaining("not approved") });
    expect(json.plan).toEqual({ version: 1, state: "in_review", approvedVersion: null, approvedAt: null, scopeChangedAt: null, firstApprovedVersion: null, reviewer: { kind: "owner", threadId: null }, review: { paused: false }, noteCounts: { draft: 0, open: 0, addressed: 0, resolved: 0 }, updatedAt: expect.any(String), updatedBy: "agent (thr_example)" });
    expect(JSON.parse(await ok(["show", "EXA-1", "--json", "--with-plan"])).plan.body).toBe(PLAN);
  });

  describe("review notes", () => {
    const owner = { kind: "person", threadId: null, name: "Owner" };
    async function withNotes() {
      const host = await setup();
      await host.ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], "thr_example");
      const taskId = JSON.parse(await host.ok(["show", "EXA-1", "--json"])).task.id;
      const call = (method: string, input: Record<string, unknown>) => host.harness.callRpc(method as never, input as never) as Promise<any>;
      await call("createPlanNote", { taskId, kind: "comment", exact: "second", prefix: "- first - ", suffix: "", headingPath: "Plan > Steps 1–4", body: "Say what second means." });
      await call("createPlanNote", { taskId, kind: "remove", exact: "None.", prefix: "", suffix: "", headingPath: "Plan > Risks" });
      await call("createPlanNote", { taskId, kind: "general", body: "Add a rollback." });
      return { ...host, call, taskId };
    }

    it("lists nothing before feedback is sent, then the sent notes in the message format", async () => {
      const { ok, call, taskId } = await withNotes();
      expect(await ok(["plan", "notes", "EXA-1"])).toBe("EXA-1 plan has no open notes");
      expect(await ok(["plan", "notes", "EXA-1", "--all"])).toContain("N1 · Comment · section \"Plan > Steps 1–4\" · draft");
      await call("sendPlanFeedback", { taskId, author: owner });
      const text = await ok(["plan", "notes", "EXA-1"], "thr_example");
      expect(text.startsWith("YOUR PLAN WAS NOT APPROVED.")).toBe(true);
      expect(text).toContain("Notes on v1 (3), in plan order:");
      expect(text).toContain("bb work-board plan submit EXA-1 --reviewer owner");
      expect(text).toContain('N1 · Comment · section "Plan > Steps 1–4"\n> second\nSay what second means.\n\nN2 · Remove · section "Plan > Risks"\n> None.\n\nN3 · General\nAdd a rollback.');
      const json = JSON.parse(await ok(["plan", "notes", "EXA-1", "--json"]));
      expect(json).toMatchObject({ taskKey: "EXA-1", version: 1, noteCounts: { open: 3 } });
      expect(json.notes.map((note: { number: number; placement: string }) => `${note.number}:${note.placement}`)).toEqual(["1:anchored", "2:anchored", "3:general"]);
      expect(await ok(["plan", "show", "EXA-1"])).toMatch(/^Plan v1 · changes_requested · updated \S+ by .* · 3 open notes$/m);
      expect(await ok(["show", "EXA-1"])).toMatch(/^Plan\s+v1 · changes_requested · 3 open notes · reviewer owner · bb work-board plan show EXA-1$/m);
      expect(JSON.parse(await ok(["show", "EXA-1", "--json"])).plan.noteCounts).toEqual({ draft: 0, open: 3, addressed: 0, resolved: 0 });
    });

    it("replies to a note, marks it addressed in the current version and hides it from the open list", async () => {
      const { ok, run, call, taskId } = await withNotes();
      expect((await run(["plan", "reply", "EXA-1", "N1", "--body", "Early"])).stderr).toContain("not been sent");
      await call("sendPlanFeedback", { taskId, author: owner });
      expect((await run(["plan", "reply", "EXA-1", "first", "--body", "x"])).stderr).toContain("not a note number");
      expect((await run(["plan", "reply", "EXA-1", "N9", "--body", "x"])).stderr).toContain("no note N9");
      expect(await ok(["plan", "reply", "EXA-1", "N1", "--body", "Looking at it."], "thr_example")).toBe("EXA-1 N1 answered · not marked addressed");
      expect(await ok(["plan", "reply", "EXA-1", "n1", "--body", "Explained in the text.", "--addressed"], "thr_example")).toBe("EXA-1 N1 answered · addressed in v1");
      const open = await ok(["plan", "notes", "EXA-1"]);
      expect(open).toContain("Notes on v1 (2)");
      expect(open).not.toContain("Say what second means.");
      const all = await ok(["plan", "notes", "EXA-1", "--all"]);
      expect(all).toContain("N1 · Comment · section \"Plan > Steps 1–4\" · addressed in v1\n> second\nSay what second means.\nReply from agent (thr_example): Explained in the text.");
      expect(all).toContain("N2 · Remove");
      expect(await ok(["plan", "show", "EXA-1"])).toContain("· 2 open notes");
      expect(JSON.parse(await ok(["plan", "reply", "EXA-1", "N2", "--body", "Gone.", "--addressed", "--json"], "thr_example")).note).toMatchObject({ number: 2, state: "addressed", reply: "Gone." });
    });

    it("warns, without refusing, when a plan is resubmitted while sent notes are unanswered", async () => {
      const { ok, call, taskId } = await withNotes();
      await call("sendPlanFeedback", { taskId, author: owner });
      await ok(["plan", "reply", "EXA-1", "N2", "--body", "Done.", "--addressed"], "thr_example");
      await ok(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nSome.", "--base-version", "1", "--summary", "Changed"], "thr_example");
      const submitted = await ok(["plan", "submit", "EXA-1", "--reviewer", "owner"], "thr_example");
      expect(submitted).toBe('EXA-1 plan v2 submitted for review by the owner\nThe owner reviews it in the Plan tab\nWarning: 2 notes are still unanswered: N1, N3. Answer each with `bb work-board plan reply EXA-1 N1 --body "…" --addressed`.');
      expect(await ok(["plan", "show", "EXA-1"])).toContain("Plan v2 · in_review");
    });

    it("does not warn when every sent note is answered, or when no review was requested", async () => {
      const { ok, call, taskId } = await withNotes();
      await call("sendPlanFeedback", { taskId, author: owner });
      for (const n of ["N1", "N2", "N3"]) await ok(["plan", "reply", "EXA-1", n, "--body", "Done.", "--addressed"], "thr_example");
      await ok(["plan", "edit", "EXA-1", "--section", "Risks", "--body", "## Risks\nSome.", "--base-version", "1", "--summary", "Changed"], "thr_example");
      expect(await ok(["plan", "submit", "EXA-1", "--reviewer", "owner"], "thr_example")).toBe("EXA-1 plan v2 submitted for review by the owner\nThe owner reviews it in the Plan tab");
    });
  });
});

it("exposes Context Pack history to the builder and omits payload from ordinary show", async () => {
  const { file, ok, run, harness } = await setup();
  const pack = { scope: ["src"], files: [{ path: "src/index.ts", mode: "change", contracts: [{ name: "run", consumers: [{ path: "other/use.ts", line: 9 }] }] }], uiComponents: [], sources: ["src/index.ts"] };
  expect(JSON.parse(await ok(["show", "EXA-1", "--with-plan", "--json"])).contextPack).toBeNull();
  const path = await file("context.json", JSON.stringify(pack));
  const absent = await file("absent.json", JSON.stringify({ ...pack, files: [{ path: "srcindex.ts", mode: "read", contracts: [] }] }));
  await file("src/index.ts", "");
  await file("other/use.ts", "");
  const refused = await run(["context-pack", "set", "EXA-1", "--file", absent], "thr_example");
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stderr).toContain("not in the working copy: srcindex.ts");
  const saved = JSON.parse(await ok(["context-pack", "set", "EXA-1", "--file", path, "--json"], "thr_example"));
  expect(saved.contextPack.version).toBe(1);
  expect(JSON.parse(await ok(["context-pack", "show", "EXA-1", "--json"])).contextPack.pack).toEqual(pack);
  const snapshot = JSON.parse(await ok(["show", "EXA-1", "--with-plan", "--json"]));
  expect(snapshot.contextPack).toMatchObject({ version: 1, pack, counts: { files: 1, contracts: 1, consumers: 1, outsideConsumers: 1 }, briefText: expect.stringContaining("other/use.ts:9") });
  const ordinary = JSON.parse(await ok(["show", "EXA-1", "--json"]));
  expect(ordinary.contextPack).not.toHaveProperty("pack");
  expect(ordinary.contextPack).not.toHaveProperty("briefText");
  const preflight = await harness.runCli(["preflight", "EXA-1", "--json"]);
  expect(preflight.stdout).not.toContain("description");
  // The paths are relative to the repository root, also for a caller in one of its folders with no environment.
  const marker = await file(".git", "gitdir: elsewhere");
  const inside = await harness.runCli(["context-pack", "set", "EXA-1", "--file", path], { cwd: join(dirname(marker), "src") });
  expect(inside.exitCode, inside.stderr).toBe(0);
});
