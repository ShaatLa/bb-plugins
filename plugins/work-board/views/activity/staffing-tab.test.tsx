// @vitest-environment jsdom
// The real card view and API on a fake plugin host: the Staffing tab beside Activity, from the stored staffing log only.
import { cleanup, fireEvent, within } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it } from "vitest";
import { createStore, registerTasksApi } from "../../api/index.js";
import { appendEvent, setEnabled } from "../../staffing/store.js";
import { tasksRpcContract } from "../../shared/contract.js";

if (!window.matchMedia) {
  window.matchMedia = (query: string) =>
    ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) as never;
}
if (!globalThis.ResizeObserver) globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as never;
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};

const app = await loadPluginApp(() => import("../../app"));
afterEach(cleanup);
const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));

async function mount(options: { enabled?: boolean; history?: boolean; imported?: boolean; titles?: Record<string, string> } = {}) {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { threads: { list: async () => [], get: async () => { throw new Error("host unavailable"); } }, providers: { list: async () => [] } } });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const db = bb.storage.database();
  const project = store.tasks.createProject({ name: "Feed", prefix: "STF", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Card" });
  store.tasks.createComment({ taskId: task.id, kind: "agent", authorName: "agent", threadId: "thr_a", body: "Ordinary progress" });
  if (options.enabled) setEnabled(db, project.id, true);
  if (options.history) seed(db, task.id, options.imported === true);
  const rpc: Record<string, (input: unknown) => Promise<unknown>> = {};
  for (const method of Object.keys(tasksRpcContract)) rpc[method] = (input) => harness.callRpc(method as never, input as never);
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc: rpc as never, sdk: { threads: { list: async (query?: { threadIds?: readonly string[] }) => (query?.threadIds ?? []).filter((id) => options.titles?.[id] !== undefined).map((id) => ({ id, title: options.titles![id] })) } } as never });
  return { slot, harness, task, dispose: async () => { cleanup(); await harness.dispose(); } };
}

type Db = ReturnType<typeof createFakePluginHost>["bb"]["storage"] extends { database(): infer D } ? D : never;
/** One neutral round of every event kind, all stamped by the same millisecond: the committed order is the only order. */
function seed(db: Db, taskId: string, imported: boolean) {
  const old = "round-old", cur = "round-cur", at = "2026-01-01T00:00:00.000Z";
  db.prepare("INSERT INTO staffing_rounds(id, task_id, number, state, revision, declared_by, imported, created_at) VALUES (?, ?, 1, 'superseded', 2, 'thr_lead', ?, ?)").run(old, taskId, imported ? 1 : 0, at);
  db.prepare("INSERT INTO staffing_rounds(id, task_id, number, state, revision, declared_by, acting, imported, created_at) VALUES (?, ?, 2, ?, 9, 'thr_manager', 1, ?, ?)").run(cur, taskId, imported ? "closed" : "open", imported ? 1 : 0, at);
  const role = db.prepare("INSERT INTO staffing_roles(round_id, role, state, reason, lead_profile, lead_reason, lead_by, lead_at, planner_profile, planner_reason, planner_by, planner_at, agreed_profile, agreed_how, agreed_by, agreed_at, agreed_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  role.run(cur, "executor", "started", "Implementation", "light", "Small", "thr_lead", at, "standard", "Shared code", "thr_planner", at, "standard", "lead_accept", "thr_lead", at, "Planner knows the code");
  role.run(cur, "designer", "waiting", "Mockups", "light", "Simple", "thr_lead", at, null, null, null, null, null, null, null, null, null);
  db.prepare("INSERT INTO staffing_launches(attempt_id, task_id, round_id, role, kind, profile_key, thread_id, tier, provider_id, model_id, effort, catalog_revision, fallback_reason, attachment, created_at) VALUES ('att-1', ?, ?, 'executor', 'emergency', 'standard', 'thr_child', 'medium', 'provider-a', 'model-a', 'high', 'rev-1', 'Pace fallback', 'unconfirmed', ?)").run(taskId, cur, at);
  const kinds: [string, string, Record<string, unknown>][] = [
    ["roles_declared", "thr_manager", { acting: true, roles: [{ role: "executor", reason: "Implementation" }, { role: "designer", reason: "Mockups" }] }],
    ["proposal", "thr_lead", { side: "lead", profile: "light", reason: "Small", heavy: false }],
    ["proposal", "thr_planner", { side: "planner", profile: "standard", reason: "Shared code", heavy: false }],
    ["mismatch", "Work Board", { lead: "light", planner: "standard" }],
    ["decision", "thr_lead", { profile: "standard", how: "lead_accept", reason: "Planner knows the code" }],
    ["override", "thr_lead", { profile: "strong", reason: "Needs more" }],
    ["claim", "Work Board", { attemptId: "att-1", kind: "automatic", profile: "standard" }],
    ["hold", "Spawn Gate", { code: "project_active_card_limit", message: "At the limit" }],
    ["refusal", "Spawn Gate", { code: "profile_invalid", message: "Model is gone" }],
    ["emergency_requested", "thr_lead", { reason: "Catalog broken", acting: false }],
    ["unknown", "Spawn Gate", { message: "May have started" }],
    ["started", "Spawn Gate", { kind: "emergency", profile: "standard", threadId: "thr_child", actual: { providerId: "provider-a", modelId: "model-a", effort: "high", tier: "medium" }, attachment: "unconfirmed" }],
    ["fallback", "Spawn Gate", { reason: "Pace fallback" }],
    ["outcome", "Work Board", { version: 1, cost: { usd: null }, reviewRounds: { value: 2 } }],
  ];
  appendEvent(db, { taskId, roundId: old, kind: "superseded", actor: "Work Board", data: { cause: "scope_change", detail: "A scope change reopened staffing" } });
  for (const [kind, actor, data] of kinds) appendEvent(db, { taskId, roundId: cur, role: ["roles_declared", "mismatch"].includes(kind) ? null : "executor", kind: kind as never, actor, data: data as never });
  db.prepare("UPDATE staffing_events SET created_at=?").run(at);
  // An archive carries codes only: no peer message reaches an imported log.
  if (imported) db.prepare("UPDATE staffing_events SET data=json_remove(data, '$.message', '$.detail', '$.attemptId') WHERE kind IN ('hold','refusal','unknown')").run();
}

describe("the Staffing tab", () => {
  it("is absent for a project with staffing off and no history, and Activity is unchanged", async () => {
    const t = await mount();
    await t.slot.findByText("Ordinary progress");
    await settle();
    expect(t.slot.queryByRole("tab", { name: "Staffing" })).toBeNull();
    await t.dispose();
  });

  it("shows the missing-declaration state on an enabled project without a round", async () => {
    const t = await mount({ enabled: true });
    await t.slot.findByRole("tab", { name: "Staffing" });
    expect(t.slot.getByRole("tab", { name: "Activity" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.mouseDown(t.slot.getByRole("tab", { name: "Staffing" }), { button: 0 });
    await t.slot.findByTestId("staffing-missing");
    expect(t.slot.queryByText("Ordinary progress")).toBeNull();
    await t.dispose();
  });

  it("switches with the mouse and the keyboard, keeping Activity as the default", async () => {
    const t = await mount({ enabled: true, history: true });
    await t.slot.findByText("Ordinary progress");
    const activity = await t.slot.findByRole("tab", { name: "Activity" });
    expect(activity.getAttribute("aria-selected")).toBe("true");
    // Keyboard: arrow to the next tab; the focused tab is selected.
    activity.focus();
    fireEvent.keyDown(activity, { key: "ArrowRight" });
    await t.slot.findByLabelText("Staffing", { selector: "[role=tabpanel]" });
    expect(t.slot.getByRole("tab", { name: "Staffing" }).getAttribute("aria-selected")).toBe("true");
    expect(t.slot.queryByText("Ordinary progress")).toBeNull();
    fireEvent.keyDown(t.slot.getByRole("tab", { name: "Staffing" }), { key: "ArrowLeft" });
    await t.slot.findByText("Ordinary progress");
    // Mouse back and forth.
    fireEvent.mouseDown(t.slot.getByRole("tab", { name: "Staffing" }), { button: 0 });
    await t.slot.findByLabelText("Staffing", { selector: "[role=tabpanel]" });
    fireEvent.mouseDown(t.slot.getByRole("tab", { name: "Activity" }), { button: 0 });
    await t.slot.findByText("Ordinary progress");
    await t.dispose();
  });

  it("shows the current round first with every event in committed order, and no staffing event in the card's Activity", async () => {
    const t = await mount({ enabled: true, history: true });
    fireEvent.mouseDown(await t.slot.findByRole("tab", { name: "Staffing" }), { button: 0 });
    const events = await t.slot.findByLabelText("Round 2 events");
    const lines = within(events).getAllByRole("listitem").map((item) => item.textContent ?? "");
    const order = ["declared executor", "lead proposal by thr_lead", "planner proposal by thr_planner", "proposals differ", "accepted the planner", "overrode the choice", "launch claimed", "held (project_active_card_limit)", "refused (profile_invalid)", "asked for a manual start", "outcome unknown", "manual start thr_child", "another provider", "outcome v1"];
    expect(order.map((part) => lines.findIndex((line) => line.includes(part)))).toEqual(order.map((_, index) => index));
    // Round 2 is first on the page; the older round sits below, collapsed.
    const panel = t.slot.getByRole("tabpanel", { name: "Staffing" });
    expect(panel.querySelector("[data-testid=staffing-round-2]")!.compareDocumentPosition(panel.querySelector("details")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(panel).getByText(/Earlier rounds \(1\)/)).toBeTruthy();
    // Roles show both proposals, the decision, the wait and the started session with its historical tuple.
    const executor = within(panel).getByLabelText("Role executor");
    expect(executor.textContent).toMatch(/Lead:.*light.*thr_lead/);
    expect(executor.textContent).toMatch(/Planner:.*standard.*thr_planner/);
    expect(executor.textContent).toMatch(/Effective: standard \(lead accept by thr_lead\)/);
    expect(within(executor).getByTestId("staffing-launch").textContent).toMatch(/thr_child.*provider-a\/model-a high \(tier medium\).*attachment unconfirmed.*fallback: Pace fallback/);
    expect(within(panel).getByLabelText("Role designer").textContent).toMatch(/Planner: not yet/);
    fireEvent.mouseDown(t.slot.getByRole("tab", { name: "Activity" }), { button: 0 });
    await t.slot.findByText("Ordinary progress");
    expect(t.slot.queryByText(/proposal by/)).toBeNull();
    await t.dispose();
  });

  it("shows thread titles instead of ids, with the full title in the tooltip and the id when a title is unknown", async () => {
    const longTitle = "Implement the staffing summary for the example card with extra detail";
    const t = await mount({ enabled: true, history: true, titles: { thr_lead: "Example lead", thr_manager: "Example manager", thr_child: longTitle } });
    fireEvent.mouseDown(await t.slot.findByRole("tab", { name: "Staffing" }), { button: 0 });
    const panel = await t.slot.findByRole("tabpanel", { name: "Staffing" });
    await within(panel).findAllByText("Example lead");
    const events = within(panel).getByLabelText("Round 2 events").textContent ?? "";
    expect(events).toContain("Example manager declared executor");
    expect(events).toContain("lead proposal by Example lead");
    expect(events).toContain("planner proposal by thr_planner"); // no title known: the id stays
    expect(events).not.toContain("thr_lead");
    const executor = within(panel).getByLabelText("Role executor");
    expect(executor.textContent).toMatch(/Lead:.*light.*\(Example lead\)/);
    expect(executor.textContent).toMatch(/Planner:.*\(thr_planner\)/);
    const started = within(within(executor).getByTestId("staffing-launch")).getByRole("button");
    expect(started.textContent).toBe("Implement the staffing summary for the…");
    expect(started.querySelector("span")!.getAttribute("title")).toBe(longTitle);
    expect(within(within(panel).getByTestId("staffing-round-2")).getByText(/Round 2 · .*declared by/).textContent).toContain("declared by Example manager");
    // Every name opens its thread: one in an event line, and one whose title is unknown.
    const eventList = within(panel).getByLabelText("Round 2 events");
    fireEvent.click(within(eventList).getAllByRole("button", { name: "Example lead" })[0]!);
    fireEvent.click(within(eventList).getAllByRole("button", { name: "thr_planner" })[0]!);
    expect(t.slot.navigateCalls).toEqual([{ method: "toThread", threadId: "thr_lead" }, { method: "toThread", threadId: "thr_planner" }]);
    expect(within(eventList).getAllByRole("button", { name: "Example lead" })[0]!.getAttribute("title")).toBe("Example lead");
    expect(within(eventList).queryByRole("button", { name: "Work Board" })).toBeNull();
    await t.dispose();
  });

  it("renders an imported card from the stored rounds alone, without calling Spawn Gate", async () => {
    const t = await mount({ history: true, imported: true });
    fireEvent.mouseDown(await t.slot.findByRole("tab", { name: "Staffing" }), { button: 0 });
    const panel = await t.slot.findByRole("tabpanel", { name: "Staffing" });
    expect(panel.textContent).toMatch(/Round 2 · closed · imported/);
    expect(within(panel).getByTestId("staffing-launch").textContent).toMatch(/provider-a\/model-a high/);
    // Holds, refusals and unknown outcomes read from their codes, since an archive has no peer message.
    expect(panel.textContent).toMatch(/held \(project_active_card_limit\): the project is at its active-card limit/);
    expect(panel.textContent).toMatch(/refused \(profile_invalid\): the profile's model or effort is not valid on this host/);
    expect(panel.textContent).toMatch(/outcome unknown: a session may exist/);
    expect(t.harness.sdk.callsTo("plugins.callRpc")).toHaveLength(0);
    await t.dispose();
  });
});
