import { expect, it, vi } from "vitest";
import { fixture, project } from "./fixture";
import { capture, costs, marker, windowFor } from "./costs";

it("excludes queue time, detects grouped work and ignores incomplete turns", () => {
  const make = (type: string, createdAt: number, data: unknown = {}) => ({
    type,
    createdAt,
    data,
    scope: { kind: "turn", turnId: "turn" },
  });
  const events = [
    make("client/turn/requested", 10, { requestId: "req", input: [{ text: marker("id") }] }),
    make("turn/input/accepted", 99, { clientRequestId: "req" }),
    make("turn/started", 100),
    make("turn/completed", 120),
  ];
  expect(windowFor(events, "id")).toEqual({ start: 100, end: 120, mixed: false });
  const grouped = make("client/turn/requested", 10, {
    requestId: "req",
    inputGroups: [[{ text: marker("id") }], [{ text: "other work" }]],
  });
  expect(windowFor([grouped, ...events.slice(1)], "id")?.mixed).toBe(true);
  expect(windowFor(events.slice(0, 3), "id")).toBeUndefined();
  const parts = (...input: object[]) => [
    make("client/turn/requested", 10, { requestId: "req", input }),
    ...events.slice(1),
  ];
  const line = { text: marker("id") + " New Slack message." };
  const hidden = { text: "rules", visibility: "agent-only" };
  expect(windowFor(parts(line, hidden), "id")?.mixed).toBe(false);
  expect(windowFor(parts(line, { text: "other work" }), "id")?.mixed).toBe(true);
  expect(windowFor(parts(line, hidden, hidden), "id")?.mixed).toBe(true);
  expect(windowFor([...events, make("turn/input/accepted", 108, { clientRequestId: "other" })], "id")?.mixed).toBe(
    true,
  );
});

const usage = (estimated = false) => ({
  threadCount: 1,
  cost: { usd: 0.01, tokens: { freshIn: 5, cacheRead: 2, cacheWrite: 1, output: 2 }, partial: false, estimated },
});
function setup() {
  const f = fixture();
  const add = (id: string, thread: string, start: number, end: number) =>
    f.store.run(
      "INSERT INTO jobs(id,project,manager,state,start,end,started) VALUES(?,?,?,'answered',?,?,1)",
      id,
      project.id,
      thread,
      start,
      end,
    );
  add("a", "first", 100, 110);
  add("b", "first", 120, 130);
  const rpc = vi.fn(async () => usage());
  f.harness.sdk.stub("plugins.callRpc", rpc);
  return { ...f, add, rpc };
}
it("queries two clean windows separately and counts only one with usage", async () => {
  const f = setup();
  f.rpc.mockResolvedValueOnce({ ...usage(), threadCount: 0 });
  expect(await costs(f.bb, f.store)).toMatchObject({
    measured: 1,
    questions: 2,
    coverage: 0.5,
    tokens: 10,
    usd: 0.01,
    unknown: 1,
  });
  expect(f.rpc).toHaveBeenCalledTimes(2);
  expect(f.rpc).toHaveBeenCalledWith(
    expect.objectContaining({
      input: { includeDescendants: false, spans: [{ threadId: "first", from: 120, to: 130 }] },
    }),
  );
});
it("never charges the same estimated hour twice", async () => {
  const f = setup();
  f.rpc.mockResolvedValue(usage(true));
  expect(await costs(f.bb, f.store)).toMatchObject({ measured: 0, questions: 2, unknown: 2, usd: null, tokens: null });
});
it("separates overlapping spans while retaining the other manager's turn", async () => {
  const f = setup();
  f.add("c", "first", 105, 128);
  f.add("d", "second", 101, 140);
  expect(await costs(f.bb, f.store)).toMatchObject({ measured: 1, mixed: 3, usd: 0.01 });
});
it("retains counts when Tokenomos is unavailable", async () => {
  const f = setup();
  f.rpc.mockRejectedValue(new Error("not installed"));
  expect(await costs(f.bb, f.store)).toMatchObject({
    answered: 2,
    measured: 0,
    unknown: 2,
    tokenomosUnavailable: true,
    usd: null,
  });
});

it("captures a settled question within the host's 100-event limit", async () => {
  const f = fixture();
  const job = await f.question();
  const read = vi.fn(async () => []);
  f.harness.sdk.stub("threads.events.list", read);
  await capture(f.bb, f.store, job.manager!);
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ limit: "100" }));
});

it("charges a silent turn and a mixed-outcome batch once each, excluding pre-dispatch cancellation", async () => {
  const f = setup();
  f.store.run("UPDATE jobs SET state='skipped' WHERE id='a'");
  f.store.run("INSERT INTO jobs(id,project,state,manager,leader) VALUES('f',?,'offered','first','b')", project.id);
  f.store.run("INSERT INTO jobs(id,project,state,manager) VALUES('c',?,'cancelled','first')", project.id);
  expect(await costs(f.bb, f.store)).toMatchObject({
    messages: 4,
    turns: 2,
    answered: 1,
    skipped: 1,
    offered: 1,
    failed: 1,
    cancelled: 1,
    measured: 2,
    coverage: 1,
    usd: 0.02,
    tokens: 20,
  });
  expect(f.rpc).toHaveBeenCalledTimes(2);
});

it("keeps a leader visible for capture behind more than 50 unmarked followers", async () => {
  const f = fixture(),
    job = await f.question();
  for (let i = 0; i < 55; i++)
    f.store.run(
      "INSERT INTO jobs(id,manager,state,leader) VALUES(?,?,'skipped',?)",
      "follow-" + i,
      job.manager,
      job.id,
    );
  const event = (type: string, createdAt: number, data: unknown = {}) => ({
    type,
    createdAt,
    data,
    scope: { kind: "turn", turnId: "turn" },
  });
  f.harness.sdk.stub(
    "threads.events.list",
    async () =>
      [
        event("client/turn/requested", 1, { requestId: "req", input: [{ text: marker(job.id) }] }),
        event("turn/started", 2),
        event("turn/input/accepted", 3, { clientRequestId: "req" }),
        event("turn/completed", 4),
      ] as never,
  );
  await capture(f.bb, f.store, job.manager!);
  expect(f.store.job(job.id)).toMatchObject({ start: 2, end: 4 });
});

it("reports the manager and the session apart, with median wait, processing and total", async () => {
  const f = setup();
  const message = (id: string, ts: string) =>
    f.store.run("INSERT INTO inbox(id,link,root,ts) VALUES(?,?,?,?)", id, f.link.id, ts, ts);
  message("a", "0.040");
  message("b", "0.100");
  f.store.run("UPDATE jobs SET posted=112 WHERE id='a'");
  f.store.run("UPDATE jobs SET posted=150 WHERE id='b'");
  // The session's first turn comes from a spawn request: the role text around the brief does not mix it.
  f.store.run(
    "INSERT INTO jobs(id,project,manager,state,session,started) VALUES('s',?,'thr_s','answered',1,1)",
    project.id,
  );
  message("s", "0.150");
  const event = (type: string, createdAt: number, data: unknown = {}) => ({
    type,
    createdAt,
    data,
    scope: { kind: "turn", turnId: "start" },
  });
  const text = "You are the role.\n\n" + marker("s") + " Use slack_answer.";
  f.harness.sdk.stub(
    "threads.events.list",
    async () =>
      [
        event("client/turn/requested", 160, { requestId: "req", source: "spawn", input: [{ text }] }),
        event("turn/started", 200),
        event("turn/input/accepted", 201, { clientRequestId: "req" }),
        event("turn/completed", 260),
      ] as never,
  );
  await capture(f.bb, f.store, "thr_s");
  expect(f.store.job("s")).toMatchObject({ start: 200, end: 260, mixed: 0 });
  f.store.run("UPDATE jobs SET posted=250 WHERE id='s'");
  // A follower claimed after its batch's turn began waited nothing.
  f.store.run(
    "INSERT INTO jobs(id,project,manager,state,session,leader,posted) VALUES('late',?,'thr_s','answered',1,'s',290)",
    project.id,
  );
  message("late", "0.230");
  const report = await costs(f.bb, f.store);
  expect(report).toMatchObject({ messages: 4, answered: 4, measured: 3, usd: 0.03 });
  expect(report.manager).toMatchObject({
    messages: 2,
    turns: 2,
    usd: 0.02,
    queueWaitMs: 40,
    processingMs: 21,
    totalMs: 61,
  });
  expect(report.session).toMatchObject({
    messages: 2,
    turns: 1,
    usd: 0.01,
    queueWaitMs: 25,
    processingMs: 55,
    totalMs: 80,
  });
});
