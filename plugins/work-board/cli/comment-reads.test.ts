import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { decisionContext } from "../decision/context";
import { registerTasksCli } from "./index";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const host of hosts.splice(0)) await host.harness.dispose();
});

/** A card with `size` ordinary comments, and counters of what the commands take out of SQLite. */
function fixture(size: number) {
  const host = createFakePluginHost({ pluginId: "work-board" });
  hosts.push(host);
  const { bb, harness } = host;
  const reads = { bodies: 0, bytes: 0, attachmentSelects: 0 };
  const db = bb.storage.database();
  const prepare = db.prepare.bind(db);
  // Installed before the store prepares its statements.
  db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    const count = (row: unknown) => {
      const body = /\b(FROM|JOIN) comments\b/i.test(sql) ? (row as { body?: unknown } | undefined)?.body : undefined;
      if (typeof body !== "string") return;
      reads.bodies += 1;
      reads.bytes += Buffer.byteLength(body, "utf8");
    };
    const select = () => { if (/\bSELECT\b[\s\S]*\bFROM attachments\b/i.test(sql)) reads.attachmentSelects += 1; };
    const all = statement.all.bind(statement);
    const get = statement.get.bind(statement);
    statement.all = ((...args: unknown[]) => { select(); const rows = all(...(args as [])); rows.forEach(count); return rows; }) as typeof statement.all;
    statement.get = ((...args: unknown[]) => { select(); const row = get(...(args as [])); count(row); return row; }) as typeof statement.get;
    return statement;
  }) as typeof db.prepare;
  expect(bb.storage.database()).toBe(db);
  const store = createStore(bb);
  registerTasksApi(bb, store);
  registerTasksCli(bb, store, { name: "Work Board", version: "test" });
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example card", status: "in_progress" });
  const ids = Array.from({ length: size }, () => store.tasks.createComment({
    taskId: task.id, kind: "user", authorName: "Example", presetName: null, threadId: null, body: "x".repeat(2048),
  }).id);
  const measure = async (action: () => unknown) => {
    Object.assign(reads, { bodies: 0, bytes: 0, attachmentSelects: 0 });
    await action();
    return { ...reads };
  };
  const output = async (args: string[]) => {
    const result = await harness.runCli(args, { threadId: "thr_example" });
    expect(result.exitCode, result.stderr).toBe(0);
    return result.stdout!;
  };
  const run = (args: string[]) => measure(() => output(args));
  return { bb, harness, store, project, task, ids, measure, run, output };
}

it.each([10, 100, 500])("reads only what each command shows from a history of %i comments", async (size) => {
  const f = fixture(size);
  const key = f.task.key;
  const metrics = {
    showBrief: await f.run(["show", key, "--brief", "--json"]),
    showBriefText: await f.run(["show", key, "--brief"]),
    showBriefFive: await f.run(["show", key, "--brief", "--json", "--comments", "5"]),
    attachmentList: await f.run(["attachment", "list", key, "--json"]),
    commentList: await f.run(["comment", "list", key, "--preview", "--limit", "20", "--json"]),
    commentShow: await f.run(["comment", "show", f.ids[0]!, "--json"]),
    decisionContext: await f.measure(() => decisionContext(f.bb, f.store, f.task.id)),
    decisionContextCommand: await f.run(["decision", "context", key, "--json"]),
    decisionList: await f.run(["decision", "list", key, "--json"]),
  };
  console.log(`${size} comments ${JSON.stringify(metrics)}`);
  const bodies = (count: number) => ({ bodies: count, bytes: count * 2048 });
  expect(metrics).toMatchObject({
    showBrief: bodies(0),
    showBriefText: bodies(0),
    showBriefFive: bodies(5),
    attachmentList: { ...bodies(0), attachmentSelects: 2 },
    commentList: bodies(Math.min(size, 20)),
    commentShow: bodies(1),
    decisionContext: bodies(0),
    decisionContextCommand: bodies(0),
    decisionList: bodies(0),
  });
  // Two reads of the lists and one count of the card's files.
  expect(metrics.showBrief.attachmentSelects).toBeLessThanOrEqual(3);
});

it("reads no comment text for a brief view when a session is attached, and asks no author of a hidden comment", async () => {
  const f = fixture(10);
  const get = vi.fn(async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, title: `Title ${threadId}`, status: "active" }));
  const list = vi.fn(async ({ threadIds }: { threadIds?: string[] }) => Promise.all((threadIds ?? []).map((threadId) => get({ threadId }))));
  f.harness.sdk.stub("threads.get", get);
  f.harness.sdk.stub("threads.list", list);
  const agent = (threadId: string) => f.store.tasks.createComment({ taskId: f.task.id, kind: "agent", authorName: "Agent", presetName: null, threadId, body: "Report" });
  agent("thr_hidden");
  const shown = agent("thr_shown");
  f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId: "thr_example", title: "Lead", presetName: "Lead", liveStatus: "working" });
  expect(await f.run(["show", f.task.key, "--brief", "--json"])).toMatchObject({ bodies: 0 });
  expect(list.mock.calls.flatMap(([input]) => input.threadIds ?? [])).not.toContain("thr_hidden");
  for (const args of [["show", f.task.key, "--brief", "--json", "--comments", "1"], ["comment", "list", f.task.key, "--limit", "1", "--json"], ["comment", "show", shown.id, "--json"]]) {
    list.mockClear();
    expect(await f.run(args)).toMatchObject({ bodies: 1 });
    expect(list.mock.calls.flatMap(([input]) => input.threadIds ?? []), args.join(" ")).toEqual(["thr_shown"]);
  }
});

/** Mixed history: all kinds, equal creation times, evidence, and card and comment files interleaved in time. */
async function mixed() {
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.parse("2026-01-01T00:00:00.000Z");
  vi.setSystemTime(start);
  const f = fixture(0);
  const file = (owner: { taskId?: string; commentId?: string }, name: string) =>
    f.store.tasks.createAttachment({ ...owner, fileName: name, mime: "text/plain", sizeBytes: 1, blobPath: `blobs/${name}`, isImage: false });
  const comments = Array.from({ length: 12 }, (_, i) => {
    // Every pair shares one creation time: the insertion order decides.
    vi.setSystemTime(start + Math.floor(i / 2) * 1000);
    return f.store.tasks.createComment({
      taskId: f.task.id, kind: (["user", "agent", "system"] as const)[i % 3]!, authorName: `Author ${i}`, presetName: null, threadId: null,
      body: `Comment ${i}\n  ${"z".repeat(i * 30)}`,
      ...(i === 3 ? { evidence: { kind: "review" as const, head: "a".repeat(40), verdict: "approve" as const, thread: "thr_reviewer" } } : {}),
    });
  });
  const full = async () => (await f.harness.callRpc("listComments", { taskId: f.task.id }) as { comments: typeof comments }).comments;
  return { ...f, comments, full, file, at: (seconds: number) => vi.setSystemTime(start + seconds * 1000) };
}

it("pages the history as a selection over the whole of it would", async () => {
  const f = await mixed();
  const all = await f.full();
  const at = (index: number) => all[index]!.id;
  const bounds = [undefined, at(0), at(1), at(4), at(5), at(11)];
  for (const after of bounds) for (const cursor of bounds) for (const kind of [[], ["system"], ["user", "agent", "system"]]) {
    const kinds: string[] = kind.length ? kind : ["user", "agent"];
    const window = all.slice(after ? all.findIndex((c) => c.id === after) + 1 : 0, cursor ? all.findIndex((c) => c.id === cursor) : all.length);
    const selected = window.filter((c) => kinds.includes(c.kind));
    const page = selected.slice(-3);
    const args = ["comment", "list", f.task.key, "--limit", "3", ...(after ? ["--after", after] : []), ...(cursor ? ["--cursor", cursor] : []), ...kind.flatMap((k) => ["--kind", k])];
    const expected = {
      total: selected.length,
      nextCursor: selected.length > page.length ? page[0]!.id : null,
      latestCommentId: at(11),
      hiddenSystem: kinds.includes("system") ? 0 : window.filter((c) => c.kind === "system").length,
    };
    const json = JSON.parse(await f.output([...args, "--json"]));
    expect(json, args.join(" ")).toMatchObject({ ...expected, comments: page });
    const preview = JSON.parse(await f.output([...args, "--preview", "--json"]));
    expect(preview.comments.map((c: { id: string }) => c.id)).toEqual(page.map((c) => c.id));
    expect(preview.comments.map((c: { truncated: boolean }) => c.truncated)).toEqual(page.map((c) => c.body.replace(/\s+/g, " ").trim().length > 200));
    const text = await f.output(args);
    for (const comment of page) expect(text).toContain(comment.id);
    if (!page.length) expect(text).toContain("(none)");
    expect(text.includes("Older comments: add --cursor")).toBe(expected.nextCursor !== null);
    expect(text.includes(`${expected.hiddenSystem} system comment(s) hidden`)).toBe(expected.hiddenSystem > 0);
  }
  for (const option of ["--after", "--cursor"]) {
    const result = await f.harness.runCli(["comment", "list", f.task.key, option, "NOPE"]);
    expect(result.stderr).toContain(`${option.slice(2)} not found: NOPE`);
  }
  for (const comment of all) expect(JSON.parse(await f.output(["comment", "show", comment.id, "--json"]))).toEqual({ comment, attachments: [] });
});

it("lists the card's files first and then each comment's files in comment order", async () => {
  const f = await mixed();
  const empty = async () => {
    expect(JSON.parse(await f.output(["attachment", "list", f.task.key, "--json"])).attachments).toEqual([]);
    expect(await f.output(["attachment", "list", f.task.key])).toBe("No attachments.");
    expect(JSON.parse(await f.output(["show", f.task.key, "--brief", "--json"])).attachments).toEqual([]);
  };
  await empty();
  // Uploaded in the reverse of the listing order.
  const owned: [{ taskId?: string; commentId?: string }, string][] = [
    [{ commentId: f.comments[7]!.id }, "later-comment"],
    [{ taskId: f.task.id }, "card-first"],
    [{ commentId: f.comments[1]!.id }, "earlier-comment"],
    [{ commentId: f.comments[0]!.id }, "first-comment"],
    [{ commentId: f.comments[1]!.id }, "earlier-comment-again"],
    [{ taskId: f.task.id }, "card-second"],
  ];
  owned.forEach(([owner, name], index) => { f.at(100 + index); f.file(owner, name); });
  const names = ["card-first", "card-second", "first-comment", "earlier-comment", "earlier-comment-again", "later-comment"];
  const expected = names.map((name) => expect.objectContaining({ fileName: name, ...owned.find((entry) => entry[1] === name)![0] }));
  for (const args of [["attachment", "list", f.task.key, "--json"], ["show", f.task.key, "--json"], ["show", f.task.key, "--brief", "--json"]]) {
    const listed = JSON.parse(await f.output(args)).attachments;
    expect(listed).toEqual(expected);
    expect(listed[0]).not.toHaveProperty("blobPath");
  }
  for (const args of [["attachment", "list", f.task.key], ["show", f.task.key], ["show", f.task.key, "--brief"]]) {
    const text = await f.output(args);
    expect([...text.matchAll(/(card|first|earlier|later)-[a-z-]+/g)].map((match) => match[0])).toEqual(names);
  }
});

it("shows the same count, latest comments, evidence and questions without the other texts", async () => {
  const f = await mixed();
  const all = await f.full();
  await f.harness.callRpc("createQuestion", { taskId: f.task.id, prompt: "Choose", options: ["Yes", "No"] });
  const history = await f.full();
  const latest = history.at(-1)!.id;
  const full = JSON.parse(await f.output(["show", f.task.key, "--json"]));
  expect(full).toMatchObject({ comments: history, commentCount: history.length, latestCommentId: latest });
  expect(full.evidence).toEqual([expect.objectContaining({ commentId: all[3]!.id, body: all[3]!.body, authorName: "Author 3" })]);
  for (const keep of [0, 5]) {
    const brief = JSON.parse(await f.output(["show", f.task.key, "--brief", "--json", "--comments", String(keep)]));
    expect(brief).toMatchObject({
      comments: keep ? history.slice(-keep) : [], commentCount: history.length, commentsOmitted: history.length - keep, latestCommentId: latest,
      evidenceSummary: full.evidenceSummary, evidenceFlags: full.evidenceFlags,
      more: { comments: expect.stringContaining("comment list"), evidence: expect.stringContaining("evidence") },
    });
    expect(brief.questions).toHaveLength(1);
    expect(brief).not.toHaveProperty("evidence");
  }
  const text = await f.output(["show", f.task.key, "--brief"]);
  expect(text).toContain(`Latest comment: ${latest}\n(none)\n${history.length} of ${history.length} comment(s) not shown`);
  expect(text).toContain("Evidence: 1 record(s)");
  expect(text).toContain("Choose");
  const some = await f.output(["show", f.task.key, "--comments", "2"]);
  expect(some).toContain(`${history.length - 2} of ${history.length} comment(s) not shown`);
});

it("loads only decisions and the audit notes of current owner answers from a mixed history", async () => {
  const f = await mixed();
  const db = f.bb.storage.database();
  for (const index of [2, 6]) db.prepare("UPDATE comments SET decision=1 WHERE id=?").run(f.comments[index]!.id);
  f.at(100);
  const { question } = await f.harness.callRpc("createQuestion", { taskId: f.task.id, prompt: "Choose", options: ["Yes", "No"] }) as any;
  await f.harness.callRpc("answerQuestion", { questionId: question.id, revision: question.revision, selectedOptionIds: [question.options[0].id] });
  let context: ReturnType<typeof decisionContext> | undefined;
  // Two decisions and one audit note, each read once.
  expect(await f.measure(() => { context = decisionContext(f.bb, f.store, f.task.id); })).toMatchObject({ bodies: 3 });
  expect(context).toMatchObject({
    latestDecision: { id: f.comments[6]!.id, text: f.comments[6]!.body }, earlierDecisionCount: 1,
    latestOwnerAnswer: { questionId: question.id, text: "Yes" }, earlierOwnerAnswerCount: 0,
  });
  expect(await f.run(["decision", "list", f.task.key, "--json"])).toMatchObject({ bodies: 2 });
  expect(JSON.parse(await f.output(["decision", "list", f.task.key, "--json"])).comments.map((c: { id: string }) => c.id))
    .toEqual([f.comments[2]!.id, f.comments[6]!.id]);
});
