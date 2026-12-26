import { describe, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { createStore } from "../api";
import { cardOrdinaryBytes } from "../archive/card-size";
import { createUlid } from "../db/store";
import { oldChange } from "./old-notes.fixtures";

const LIST_CHANGED = "The Definition of done changed after this authorization was prepared";
const url = (n: number) => `https://example.com/run/${n}`;

async function setup(count = 3) {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const gone = new Set<string>();
  const hooks: { onThreadRead?: (threadId: string) => void } = {};
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    hooks.onThreadRead?.(threadId);
    if (gone.has(threadId)) throw new Error("gone");
    return makeThreadResponse({ id: threadId, title: "Session" });
  });
  await plugin(bb);
  const db = bb.storage.database();
  const store = createStore(bb);
  const call = (method: string, input: unknown) => harness.callRpc(method, input) as Promise<any>;
  expect((await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"])).exitCode).toBe(0);
  const projectId = (db.prepare("SELECT id FROM projects WHERE prefix='EXA'").get() as { id: string }).id;
  db.prepare("INSERT INTO attention_manager(tracker_id,manager,changed_at,previous) VALUES (?,?,?,NULL)").run(projectId, "thr_manager", new Date().toISOString());
  store.tasks.updateProject(projectId, { dodEnabled: "on" });
  const task = store.tasks.createTask({ projectId, title: "Example card", status: "todo", dodItems: Array.from({ length: count }, (_, i) => `Item ${i + 1}`) });
  const attach = (threadId: string, role: string, historical = 0) => db.prepare("INSERT INTO task_threads(id,task_id,thread_id,preset_name,title,live_status,attached_at,updated_at,role,historical_lead) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(createUlid(), task.id, threadId, "", "Session", "idle", new Date().toISOString(), new Date().toISOString(), role, historical);
  const textOf = (result: any) => ({ text: (typeof result === "string" ? result : result.content.map((part: any) => part.text ?? "").join("")) as string, failed: typeof result !== "string" && !!result.isError });
  const tool = async (name: string, input: unknown, threadId = "thr_manager") => textOf(await harness.callAgentTool(name, input, { threadId } as never));
  const read = async () => {
    const result = await harness.runCli(["dod", "show", task.key, "--json"]);
    expect(result.exitCode, result.stderr).toBe(0);
    return { bytes: Buffer.byteLength(result.stdout), items: JSON.parse(result.stdout).dod.items as { id: string; text: string; checked: boolean; version: string }[] };
  };
  const asEntries = (items: { id: string; version: string }[]) => items.map((item, i) => ({ id: item.id, version: item.version, evidence: url(i + 1) }));
  const entries = async () => asEntries((await read()).items);
  const check = (items: unknown, threadId = "thr_manager", key: string = task.key) => tool("work_board_check_dod", { key, items }, threadId);
  const notes = () => db.prepare("SELECT author_name,body FROM comments WHERE task_id=? AND kind='system' AND body LIKE 'Definition of done %' ORDER BY rowid").all(task.id) as { author_name: string; body: string }[];
  const state = () => JSON.stringify([db.prepare("SELECT * FROM task_dod_items WHERE task_id=? ORDER BY position").all(task.id), db.prepare("SELECT * FROM comments WHERE task_id=? ORDER BY rowid").all(task.id)]);
  const change = (operation: object) => call("dodChange", { key: task.key, change: operation });
  const mark = (id: string, checked: boolean, detail: string) => call("dodSetChecked", { key: task.key, id, checked, detail });
  const authorize = (id: string, detail: string, threadId = "thr_manager") => tool("work_board_authorize_dod", { kind: "check", key: task.key, id, checked: true, detail }, threadId);
  const cliCheck = (id: string, evidence: string, reference: string, ...extra: string[]) => harness.runCli(["dod", "check", task.key, "--id", id, "--evidence", evidence, "--authorization", reference, ...extra]);
  const reference = (text: string) => /wbsr_[\w-]+/.exec(text)![0];
  return { bb, harness, db, store, projectId, task, gone, hooks, call, attach, tool, read, asEntries, entries, check, notes, state, change, mark, authorize, cliCheck, reference };
}

describe("work_board_check_dod", () => {
  it("marks three items in one call with their evidence and author, and replays without new notes", async () => {
    const f = await setup();
    f.attach("thr_executor", "executor");
    const items = await f.entries();
    const comment = f.store.tasks.createComment({ taskId: f.task.id, kind: "user", authorName: "You", body: "Evidence" });
    items[2]!.evidence = comment.id;
    const signals = f.harness.realtimeSignals.length;
    const result = await f.check(items, "thr_executor");
    expect(JSON.parse(result.text)).toEqual({ checked: items.map(item => item.id), already: [] });
    expect(f.harness.realtimeSignals.slice(signals).map(signal => signal.channel).sort()).toEqual(["comments:changed", "tasks:changed"]);
    const marks = f.notes().slice(1);
    expect(marks.map(note => note.author_name)).toEqual(Array(3).fill("@thread:thr_executor"));
    expect(marks.map(note => note.body)).toEqual(items.map((item, i) => `Definition of done checked by @thread:thr_executor: item ${i + 1} ${item.id}; evidence: ${item.evidence}`));
    const before = f.state();
    const replayed = f.harness.realtimeSignals.length;
    expect(JSON.parse((await f.check(items, "thr_executor")).text)).toEqual({ checked: [], already: items.map(item => item.id) });
    expect(f.state()).toBe(before);
    expect(f.harness.realtimeSignals).toHaveLength(replayed);
  });

  it("refuses the whole call with the reason and the item at fault", async () => {
    const f = await setup();
    f.attach("thr_executor", "executor");
    const other = f.store.tasks.createTask({ projectId: f.projectId, title: "Other", dodItems: ["Other"] });
    const foreign = f.store.tasks.createComment({ taskId: other.id, kind: "user", authorName: "You", body: "Evidence" });
    const items = await f.entries();
    const second = items[1]!;
    const refused = async (input: unknown, reason: RegExp, threadId = "thr_executor") => {
      const before = f.state();
      const signals = f.harness.realtimeSignals.length;
      const result = await f.check(input, threadId);
      expect(result.failed, result.text).toBe(true);
      expect(result.text).toMatch(reason);
      expect(f.state()).toBe(before);
      expect(f.harness.realtimeSignals).toHaveLength(signals);
    };
    for (const [evidence, reason] of [["not-a-comment", "Evidence must be"], ["http://example.com", "Evidence must be"], ["https://user:pass@example.com", "Evidence must be"], [foreign.id, "Evidence must be"], [" ", "nonblank"], [`https://example.com/${"a".repeat(512)}`, "512"]])
      await refused([items[0], { ...second, evidence }, items[2]], new RegExp(`^Item ${second.id}: .*${reason}`));
    await refused([items[0], second, second], new RegExp(`^Item ${second.id}: repeated`));
    await refused([items[0], { ...second, id: "missing" }], /^Item missing: Definition of done item not found/);
    await refused(items, /Only an authorized/, "thr_reader");
    f.db.prepare("UPDATE task_threads SET role=NULL WHERE thread_id='thr_executor'").run();
    await refused(items, /Only an authorized/);
    f.db.prepare("UPDATE task_threads SET role='executor' WHERE thread_id='thr_executor'").run();
    f.store.tasks.updateTask(f.task.id, { status: "canceled" });
    await refused(items, /closed card/);
  });

  it("rolls back when the card outgrows its archive size", async () => {
    const f = await setup();
    const items = await f.entries();
    const base = cardOrdinaryBytes(f.bb, f.store, f.task.id);
    f.db.prepare("UPDATE tasks SET description=? WHERE id=?").run("x".repeat(2 * 1024 * 1024 - base), f.task.id);
    const before = f.state();
    expect((await f.check(items)).text).toBe(`Items ${items.map(item => item.id).join(", ")}: Definition of done exceeds the card's ordinary archive size limit`);
    expect(f.state()).toBe(before);
  });

  it("binds evidence to the item as read: a text edit or an uncheck after the read refuses it", async () => {
    const f = await setup();
    const [first, second, third] = await f.entries();
    const version = async (id: string) => (await f.read()).items.find(item => item.id === id)!.version;
    // Checking, reordering and changes of other items leave the version.
    await f.mark(first!.id, true, url(1));
    await f.change({ operation: "reorder", ids: [third!.id, first!.id, second!.id] });
    await f.change({ operation: "edit", id: third!.id, text: "Third, revised" });
    expect([await version(first!.id), await version(second!.id)]).toEqual([first!.version, second!.version]);
    const stale = async (items: (typeof first)[]) => {
      const before = f.state();
      const result = await f.check(items);
      expect(result.text).toMatch(/item changed/);
      expect(f.state()).toBe(before);
    };
    await stale([third]);
    await f.change({ operation: "edit", id: second!.id, text: "Changed" });
    await stale([second]);
    await f.change({ operation: "edit", id: second!.id, text: "Item 2" });
    await stale([second]);
    await f.mark(first!.id, false, "retry");
    await stale([first]);
    // The note form written before archive v48 counts the same.
    const current = await version(first!.id);
    oldChange(f.db, f.store.tasks, f.task.id, { operation: "edit", id: first!.id, text: "Changed" });
    oldChange(f.db, f.store.tasks, f.task.id, { operation: "edit", id: first!.id, text: "Item 1" });
    expect(await version(first!.id)).not.toBe(current);
  });

  it("allows exactly the sessions that may authorize a single check", async () => {
    const f = await setup(1);
    for (const [thread, role] of [["thr_lead", "lead"], ["thr_executor", "executor"], ["thr_impl", "impl"], ["thr_qa", "qa"], ["thr_reader", "reader"], ["thr_gone", "executor"]] as const) f.attach(thread, role);
    f.attach("thr_former", "lead", 1);
    f.gone.add("thr_gone");
    const [item] = await f.entries();
    const allowed: string[] = [];
    for (const thread of ["thr_manager", "thr_lead", "thr_executor", "thr_impl", "thr_qa", "thr_reader", "thr_unattached", "thr_former", "thr_gone"]) {
      const single = !(await f.authorize(item!.id, url(1), thread)).failed;
      const many = !(await f.check([item], thread)).failed;
      expect([thread, many]).toEqual([thread, single]);
      if (many) { allowed.push(thread); await f.mark(item!.id, false, "again"); item!.version = (await f.read()).items[0]!.version; }
    }
    expect(allowed).toEqual(["thr_manager", "thr_lead", "thr_executor", "thr_impl", "thr_qa"]);
  });

  it("judges the role inside the write", async () => {
    const f = await setup();
    f.attach("thr_executor", "executor");
    const items = await f.entries();
    const before = f.state();
    f.hooks.onThreadRead = () => { f.db.prepare("UPDATE task_threads SET role=NULL WHERE thread_id='thr_executor'").run(); };
    expect((await f.check(items, "thr_executor")).text).toMatch(/Only an authorized/);
    expect(f.state()).toBe(before);
  });

  it("marks a frozen list and revokes the single-check grant of a marked item", async () => {
    const f = await setup();
    f.store.tasks.updateTask(f.task.id, { status: "in_progress" });
    const items = await f.entries();
    const grant = f.reference((await f.authorize(items[0]!.id, url(1))).text);
    expect((await f.check(items)).failed).toBe(false);
    await f.mark(items[0]!.id, false, "retry");
    expect((await f.cliCheck(items[0]!.id, url(1), grant)).stderr).toContain("unknown or was already used");
  });
});

describe("list changes and --json", () => {
  it("names a changed list in the refusal of an earlier authorization", async () => {
    const f = await setup();
    const [first, second] = await f.entries();
    const prepare = async (change: object) => f.reference((await f.tool("work_board_authorize_dod", { kind: "change", key: f.task.key, change })).text);
    const add = (reference: string) => f.harness.runCli(["dod", "add", f.task.key, "--text", "Added", "--authorization", reference, "--json"]);
    const edit = (reference: string, id: string, text: string) => f.harness.runCli(["dod", "edit", f.task.key, "--id", id, "--text", text, "--authorization", reference, "--json"]);
    const remove = (reference: string, id: string) => f.harness.runCli(["dod", "remove", f.task.key, "--id", id, "--authorization", reference, "--json"]);
    const stale = await prepare({ operation: "add", text: "Added" });
    const staleRemove = await prepare({ operation: "remove", id: second!.id });
    const editedCheck = f.reference((await f.authorize(first!.id, url(1))).text);
    const expiredCheck = f.reference((await f.authorize(first!.id, url(1))).text);
    const removedCheck = f.reference((await f.authorize(second!.id, url(2))).text);
    const removedUncheck = f.reference((await f.tool("work_board_authorize_dod", { kind: "check", key: f.task.key, id: second!.id, checked: false, detail: "retry" })).text);
    const uncheck = (id: string, reference: string) => f.harness.runCli(["dod", "uncheck", f.task.key, "--id", id, "--reason", "retry", "--authorization", reference]);
    const edited = await edit(await prepare({ operation: "edit", id: first!.id, text: "Changed" }), first!.id, "Changed");
    expect(edited.exitCode, edited.stderr).toBe(0);
    expect(JSON.parse(edited.stdout).dod.items[0].text).toBe("Changed");
    expect((await add(stale)).stderr).toContain(LIST_CHANGED);
    expect((await remove(staleRemove, second!.id)).stderr).toContain(LIST_CHANGED);
    // Only a grant for the requested operation names the changed list.
    expect((await uncheck(first!.id, editedCheck)).stderr).toContain("different change");
    expect((await f.cliCheck(first!.id, url(1), editedCheck, "--json")).stderr).toContain(LIST_CHANGED);
    expect((await remove(await prepare({ operation: "remove", id: second!.id }), second!.id)).exitCode).toBe(0);
    expect((await f.cliCheck(second!.id, url(2), removedCheck)).stderr).toContain(LIST_CHANGED);
    expect((await uncheck(second!.id, removedUncheck)).stderr).toContain(LIST_CHANGED);
    expect((await uncheck(second!.id, removedCheck)).stderr).toContain("item not found");
    f.db.prepare("UPDATE session_role_grants SET expires_at=?").run(new Date(0).toISOString());
    expect((await f.cliCheck(first!.id, url(1), expiredCheck)).stderr).toContain("expired");
    const used = await prepare({ operation: "add", text: "Added" });
    expect((await add(used)).exitCode).toBe(0);
    for (const reference of [used, "wbsr_unknown"]) {
      expect((await add(reference)).stderr).toContain("unknown or was already used");
      expect((await f.cliCheck(first!.id, url(1), reference)).stderr).toContain("unknown or was already used");
    }
    const fresh = f.reference((await f.authorize(first!.id, url(1))).text);
    const checked = await f.cliCheck(first!.id, url(1), fresh, "--json");
    expect(checked.exitCode, checked.stderr).toBe(0);
    expect(JSON.parse(checked.stdout).dod.items[0].checked).toBe(true);
  });
});

/** `MEASURE=1 npx vitest run dod/check-many.test.ts -t measure --disableConsoleIntercept` prints the table. */
describe("measure single marks against one call", () => {
  type Run = { calls: number; bytes: number; notes: number; failed: number };
  async function scenario(count: number) {
    const f = await setup(count);
    f.attach("thr_executor", "executor");
    const listed = await f.read();
    const items = f.asEntries(listed.items);
    const run: Run = { calls: 0, bytes: 0, notes: 0, failed: 0 };
    const before = f.notes().length;
    const count_ = (text: string, failed: boolean) => { run.calls++; run.bytes += Buffer.byteLength(text); if (failed) run.failed++; run.notes = f.notes().length - before; };
    const single = async (item: (typeof items)[number], threadId: string, evidence = item.evidence, between?: () => void) => {
      const granted = await f.authorize(item.id, evidence, threadId);
      count_(granted.text, granted.failed);
      between?.();
      const result = await f.cliCheck(item.id, evidence, f.reference(granted.text));
      count_(result.stdout + (result.stderr ?? ""), result.exitCode !== 0);
      return result.exitCode === 0;
    };
    const many = async (input: typeof items, threadId: string) => {
      const result = await f.check(input, threadId);
      count_(result.text, result.failed);
      return !result.failed;
    };
    const dropRole = () => { f.db.prepare("UPDATE task_threads SET role=NULL WHERE thread_id='thr_executor'").run(); };
    return { ...f, readBytes: listed.bytes, items, run, single, many, dropRole };
  }
  const done = async (f: Awaited<ReturnType<typeof scenario>>) => {
    expect((await f.read()).items.every(item => item.checked)).toBe(true);
    return f.run;
  };

  it("measure", async () => {
    const rows: Record<string, unknown>[] = [];
    const reads: Record<string, unknown>[] = [];
    const row = (name: string, before: Run, after: Run) => rows.push({ scenario: name, "calls before/after": `${before.calls}/${after.calls}`, "failed": `${before.failed}/${after.failed}`, "response bytes": `${before.bytes}/${after.bytes}`, "journal notes": `${before.notes}/${after.notes}` });
    for (const size of [1, 3, 10]) {
      const old = await scenario(size);
      for (const item of old.items) await old.single(item, "thr_executor");
      const next = await scenario(size);
      reads.push({ items: size, "dod show --json bytes": next.readBytes, "of which version": size * Buffer.byteLength(`,"version":"${next.items[0]!.version}"`) });
      await next.many(next.items, "thr_executor");
      const [before, after] = [await done(old), await done(next)];
      expect([before.calls, after.calls, before.notes, after.notes]).toEqual([2 * size, 1, size, size]);
      row(`${size} items`, before, after);
      const replayed = { old: { ...old.run }, next: { ...next.run } };
      for (const item of old.items) await old.single(item, "thr_executor");
      await next.many(next.items, "thr_executor");
      const delta = (now: Run, then: Run): Run => ({ calls: now.calls - then.calls, bytes: now.bytes - then.bytes, notes: now.notes - then.notes, failed: now.failed - then.failed });
      expect([delta(old.run, replayed.old).notes, delta(next.run, replayed.next).notes]).toEqual([0, 0]);
      row(`${size} items, unchanged replay`, delta(old.run, replayed.old), delta(next.run, replayed.next));
    }
    {
      const old = await scenario(3);
      const [a, b, c] = old.items;
      await old.single(a!, "thr_executor");
      expect(await old.single(b!, "thr_executor", "not-a-comment")).toBe(false);
      await old.single(b!, "thr_executor");
      await old.single(c!, "thr_executor");
      const next = await scenario(3);
      expect(await next.many(next.items.map((item, i) => i === 1 ? { ...item, evidence: "not-a-comment" } : item), "thr_executor")).toBe(false);
      await next.many(next.items, "thr_executor");
      row("3 items, bad second evidence", await done(old), await done(next));
    }
    {
      const old = await scenario(3);
      expect(await old.single(old.items[0]!, "thr_executor", undefined, old.dropRole)).toBe(false);
      for (const item of old.items) await old.single(item, "thr_manager");
      const next = await scenario(3);
      next.hooks.onThreadRead = threadId => { if (threadId === "thr_executor") next.dropRole(); };
      expect(await next.many(next.items, "thr_executor")).toBe(false);
      await next.many(next.items, "thr_manager");
      row("3 items, role lost before the write", await done(old), await done(next));
    }
    if (process.env.MEASURE) {
      console.table(rows);
      const f = await setup(3);
      const schema = (name: string) => {
        const { description, inputSchema } = f.harness.registrations.agentTools.find(tool => tool.name === name)! as { description: string; inputSchema: unknown };
        return Buffer.byteLength(JSON.stringify({ name, description, inputSchema }));
      };
      console.table(reads);
      console.log({ "work_board_check_dod schema bytes": schema("work_board_check_dod"), "work_board_authorize_dod schema bytes (stays)": schema("work_board_authorize_dod") });
    }
  });
});
