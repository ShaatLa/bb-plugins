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
  expect(windowFor([...events, make("turn/input/accepted", 108, { clientRequestId: "other" })], "id")?.mixed).toBe(true);
});

const usage = (estimated = false) => ({
  threadCount: 1,
  cost: { usd: 0.01, tokens: { freshIn: 5, cacheRead: 2, cacheWrite: 1, output: 2 }, partial: false, estimated },
});
function setup() {
  const f = fixture();
  const add = (id: string, thread: string, start: number, end: number) =>
    f.store.run(
      "INSERT INTO jobs(id,project,manager,state,start,end) VALUES(?,?,?,'answered',?,?)",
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
    expect.objectContaining({ input: { includeDescendants: false, spans: [{ threadId: "first", from: 120, to: 130 }] } }),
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
