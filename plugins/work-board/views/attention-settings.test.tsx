// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "../api";
import { registerAttention } from "../attention/rpc";
import { prEventSettings, setPrEventSetting } from "../git-sync/events";
import { tasksRpcContract } from "../shared/contract";

window.matchMedia ??= (media: string) => ({ matches: false, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
Element.prototype.scrollIntoView ??= () => {};
window.PointerEvent ??= window.MouseEvent as typeof PointerEvent;
Element.prototype.setPointerCapture ??= () => {};

const app = await loadPluginApp(() => import("../app"));
afterEach(() => { cleanup(); window.localStorage.clear(); });

// The delivery controls sit in a disclosure whose summary shows the sender and any warning.
const openDelivery = (section: HTMLElement) => {
  const details = section.querySelector("details")!;
  if (!details.open) fireEvent.click(details.querySelector("summary")!);
};
const noticesSwitch = (section: HTMLElement) => within(section).getByRole("switch", { name: "Stale-status notices" });

it("shows the saved Oracle session by its title, not its ID", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  let release!: () => void;
  const titles = new Promise<void>(resolve => { release = resolve; });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    bb.storage.database().prepare("INSERT INTO oracle_settings(tracker_id, bb_project_id, thread_id) VALUES (?, ?, ?)").run(project.id, "proj_other", "thr_oracle");
    const thread = threadSummary({ id: "thr_oracle", projectId: "proj_other", title: "Oracle" });
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: { threads: { list: async input => {
      if (!input?.threadIds?.includes(thread.id)) return [];
      await titles;
      return [thread];
    } } } });
    const pending = await settings.findByRole("button", { name: "Oracle session: Loading…" });
    expect(pending.textContent).toBe("Loading…");
    expect(settings.container.innerHTML).not.toContain("thr_oracle");
    release();
    expect(await settings.findByRole("button", { name: "Oracle session: Oracle" })).toBeTruthy();
    expect(settings.getByRole("button", { name: "Remove Oracle session" })).toBeTruthy();
    expect(settings.queryByRole("combobox", { name: "Oracle BB project" })).toBeNull();
    expect(settings.queryByRole("textbox", { name: "Oracle thread ID" })).toBeNull();
  } finally { release(); cleanup(); await harness.dispose(); }
});

it("shows the saved Oracle session's ID only when its title cannot be read", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    bb.storage.database().prepare("INSERT INTO oracle_settings(tracker_id, bb_project_id, thread_id) VALUES (?, ?, ?)").run(project.id, "proj_other", "thr_oracle");
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: { threads: { list: async () => { throw new Error("Unavailable"); } } } });
    expect(await settings.findByRole("button", { name: "Oracle session: thr_oracle" })).toBeTruthy();
  } finally { cleanup(); await harness.dispose(); }
});

it("picks the Oracle session from every project by name or pasted ID and removes it", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  let releaseThreads!: () => void;
  const threadsReady = new Promise<void>(resolve => { releaseThreads = resolve; });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const oracle = threadSummary({ id: "thr_oracle", projectId: "proj_other", title: "Oracle" });
    const writer = threadSummary({ id: "thr_notes", projectId: "proj_second", title: "Release notes" });
    const exact = threadSummary({ id: "thr_exact", projectId: "proj_second", title: "Pasted session" });
    const projectOf: Record<string, string> = { thr_oracle: "proj_other", thr_notes: "proj_second", thr_exact: "proj_second" };
    harness.sdk.stub("threads.get", async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: projectOf[threadId]! }));
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const lists: Array<{ projectId?: string }> = [];
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: {
      projects: { list: async () => [{ id: "proj_other", name: "Other project" }, { id: "proj_second", name: "Second project" }] as never },
      threads: { list: async input => {
        if (input?.threadIds) return [oracle, writer, exact].filter(thread => input.threadIds!.includes(thread.id));
        lists.push({ projectId: input?.projectId });
        await threadsReady;
        return [oracle, writer];
      } },
    } });
    const trigger = await settings.findByRole("button", { name: "Oracle session: No session" });
    await waitFor(() => expect(trigger.hasAttribute("disabled")).toBe(false));
    expect(settings.queryByRole("button", { name: "Remove Oracle session" })).toBeNull();
    const openPicker = async () => {
      fireEvent.click(settings.getByRole("button", { name: /^Oracle session:/ }));
      const search = await within(document.body).findByPlaceholderText("Search by session name");
      return { search, picker: search.closest<HTMLElement>("[cmdk-root]")! };
    };
    let { search, picker } = await openPicker();
    expect(await within(picker).findByText("Loading sessions…")).toBeTruthy();
    releaseThreads();
    expect((await within(picker).findByRole("option", { name: /^Oracle/ })).textContent).toBe("OracleOther project");
    expect(lists).toEqual([{ projectId: undefined }]);
    fireEvent.change(search, { target: { value: "release" } });
    expect(within(picker).queryByRole("option", { name: /^Oracle/ })).toBeNull();
    fireEvent.click(within(picker).getByRole("option", { name: /^Release notes/ }));
    const read = () => harness.callRpc("getOracleSettings", { projectId: project.id });
    await waitFor(async () => expect(await read()).toMatchObject({ bbProjectId: "proj_second", threadId: "thr_notes" }));
    expect(await settings.findByRole("button", { name: "Oracle session: Release notes" })).toBeTruthy();

    ({ search, picker } = await openPicker());
    fireEvent.change(search, { target: { value: "thr_exact" } });
    fireEvent.click(await within(picker).findByRole("option", { name: /^Pasted session/ }));
    await waitFor(async () => expect(await read()).toMatchObject({ bbProjectId: "proj_second", threadId: "thr_exact" }));

    harness.sdk.stub("threads.get", async () => { throw new Error("Unavailable"); });
    ({ picker } = await openPicker());
    fireEvent.click(await within(picker).findByRole("option", { name: /^Oracle/ }));
    expect((await settings.findByRole("alert")).textContent).toContain("Unavailable");
    expect(await settings.findByRole("button", { name: "Oracle session: Pasted session" })).toBeTruthy();

    fireEvent.click(settings.getByRole("button", { name: "Remove Oracle session" }));
    await waitFor(async () => expect(await read()).toMatchObject({ bbProjectId: null, threadId: null }));
    expect(await settings.findByRole("button", { name: "Oracle session: No session" })).toBeTruthy();
    expect(settings.queryByRole("button", { name: "Remove Oracle session" })).toBeNull();
  } finally { releaseThreads(); cleanup(); await harness.dispose(); }
});

it("keeps exact-ID manager lookup available without a linked project", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const thread = threadSummary({ id: "thr_exact", projectId: "proj_example", title: "Exact manager" });
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: { threads: { list: async input => input?.threadIds?.includes(thread.id) ? [thread] : [] } } });
    const section = await settings.findByRole("region", { name: "Manager" });
    const picker = await within(section).findByRole("button", { name: /^Manager thread:/ });
    await waitFor(() => expect(picker.hasAttribute("disabled")).toBe(false));
    fireEvent.click(picker);
    fireEvent.change(await within(document.body).findByPlaceholderText(/search.*thread/i), { target: { value: "thr_exact" } });
    fireEvent.click(await within(document.body).findByRole("option", { name: "Exact manager" }));
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "updateAttentionManager", input: { projectId: project.id, manager: "thr_exact" } }));
  } finally { cleanup(); await harness.dispose(); }
});

it("binds a hidden session by its pasted ID, but not a hidden Side Chat fork", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const hidden = threadSummary({ id: "thr_hidden", projectId: "proj_example", title: "Hidden session", visibility: "hidden" });
    const fork = threadSummary({ id: "thr_fork", projectId: "proj_example", title: "Side chat", visibility: "hidden", originKind: "fork", originPluginId: "side-chat" });
    harness.sdk.stub("threads.get", async () => makeThreadResponse(hidden));
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const lookups: string[] = [];
    // Like bb, the list leaves hidden sessions out unless they are asked for.
    const options: NonNullable<Parameters<typeof renderSlot>[2]> = { rpc, sdk: { projects: { list: async () => [] }, threads: { list: async input => {
      if (!input?.includeHidden) return [];
      lookups.push(...input.threadIds ?? []);
      return [hidden, fork].filter(thread => input.threadIds?.includes(thread.id));
    } } } };
    const settings = renderSlot(app.settingsSections[0]!, {}, options);
    const trigger = await settings.findByRole("button", { name: "Oracle session: No session" });
    await waitFor(() => expect(trigger.hasAttribute("disabled")).toBe(false));
    fireEvent.click(trigger);
    const search = await within(document.body).findByPlaceholderText("Search by session name");
    fireEvent.change(search, { target: { value: "thr_fork" } });
    await waitFor(() => expect(lookups).toContain("thr_fork"));
    expect(await within(document.body).findByText("No matching threads.")).toBeTruthy();
    expect(within(document.body).queryByRole("option", { name: "Side chat" })).toBeNull();
    fireEvent.change(search, { target: { value: "thr_hidden" } });
    fireEvent.click(await within(document.body).findByRole("option", { name: "Hidden session" }));
    await waitFor(async () => expect(await harness.callRpc("getOracleSettings", { projectId: project.id })).toMatchObject({ bbProjectId: "proj_example", threadId: "thr_hidden" }));
    cleanup();
    const reopened = renderSlot(app.settingsSections[0]!, {}, options);
    expect(await reopened.findByRole("button", { name: "Oracle session: Hidden session" })).toBeTruthy();
  } finally { cleanup(); await harness.dispose(); }
});

it("keeps the removal when an earlier Oracle bind is still looking up the session", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const thread = threadSummary({ id: "thr_oracle", projectId: "proj_example", title: "Oracle" });
    harness.sdk.stub("threads.get", async ({ threadId }) => { await gate; return makeThreadResponse({ id: threadId, projectId: "proj_example" }); });
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: { projects: { list: async () => [] }, threads: { list: async () => [thread] } } });
    const trigger = await settings.findByRole("button", { name: "Oracle session: No session" });
    await waitFor(() => expect(trigger.hasAttribute("disabled")).toBe(false));
    fireEvent.click(trigger);
    fireEvent.click(await within(document.body).findByRole("option", { name: "Oracle" }));
    await waitFor(() => expect(harness.sdk.callsTo("threads.get")).toHaveLength(1));
    fireEvent.click(await settings.findByRole("button", { name: "Remove Oracle session" }));
    await waitFor(() => expect(settings.rpcCalls.filter(call => call.method === "updateOracleBinding")).toHaveLength(2));
    release();
    await waitFor(async () => expect(await harness.callRpc("getOracleSettings", { projectId: project.id })).toMatchObject({ bbProjectId: null, threadId: null }));
    expect(await settings.findByRole("button", { name: "Oracle session: No session" })).toBeTruthy();
    expect(settings.queryByRole("alert")).toBeNull();
  } finally { release(); cleanup(); await harness.dispose(); }
});

it("shows Oracle mode write errors inline", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const rpc: Record<string, (input: unknown) => unknown> = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    rpc.updateOracleMode = async () => { throw new Error("Mode unavailable"); };
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: { threads: { list: async () => [] } } });
    const mode = await settings.findByRole("combobox", { name: "Oracle mode" });
    await waitFor(() => expect(mode).toHaveProperty("disabled", false));
    fireEvent.click(mode); fireEvent.click(await settings.findByRole("option", { name: "Autonomous" }));
    expect((await settings.findByRole("alert")).textContent).toBe("Mode unavailable");
  } finally { cleanup(); await harness.dispose(); }
});

it("says why the Oracle controls stay disabled when the settings cannot be read", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const rpc: Record<string, (input: unknown) => unknown> = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    rpc.getOracleSettings = async () => { throw new Error("Settings unavailable"); };
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: { threads: { list: async () => [] } } });
    // Each Oracle block reads its own settings and says so.
    expect((await settings.findAllByRole("alert")).map((alert) => alert.textContent)).toEqual(["Settings unavailable", "Settings unavailable"]);
    expect(settings.getByRole("button", { name: /^Oracle session:/ })).toHaveProperty("disabled", true);
  } finally { cleanup(); await harness.dispose(); }
});

it("explains the Oracle mode in its hint, saves Autonomous and reads it back", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    bb.storage.database().prepare("INSERT INTO oracle_settings(tracker_id, bb_project_id, thread_id) VALUES (?, 'proj_other', 'thr_oracle')").run(project.id);
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: { threads: { list: async () => [] } } });
    const mode = await settings.findByRole("combobox", { name: "Oracle mode" });
    await waitFor(() => expect(mode).toHaveProperty("disabled", false));
    expect(mode.textContent).toBe("Test");
    expect(settings.getByText("The Oracle gets a copy of each decision question. You answer on the card.")).toBeTruthy();
    fireEvent.click(mode); fireEvent.click(await settings.findByRole("option", { name: "Autonomous" }));
    await waitFor(async () => expect(await harness.callRpc("getOracleSettings", { projectId: project.id })).toMatchObject({ mode: "autonomous" }));
    await waitFor(() => expect(mode.textContent).toBe("Autonomous"));
    expect(settings.getByText("The Oracle answers decision questions on the card. Checks, permissions and approvals stay with you.")).toBeTruthy();
  } finally { cleanup(); await harness.dispose(); }
});

it("shows the rows of the chosen Oracle session type and saves each on its own", async () => {
  const tiers = { modelTiers: { top: ["codex/model-example-a", "claude-code/model-example-b"], fast: "codex/model-example-c" } };
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: {
    projects: { list: async () => [{ id: "proj_example", name: "Linked project" }, { id: "proj_oracle", name: "Oracle workspace" }] as never },
    plugins: { callRpc: async () => tiers as never },
  } });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue", linkedBbProjectId: "proj_example" });
    bb.storage.database().prepare("INSERT INTO oracle_settings(tracker_id, bb_project_id, thread_id) VALUES (?, ?, ?)").run(project.id, "proj_other", "thr_oracle");
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const thread = threadSummary({ id: "thr_oracle", projectId: "proj_other", title: "Oracle" });
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: { threads: { list: async () => [thread] } } });
    const read = () => harness.callRpc("getOracleSettings", { projectId: project.id });
    const choose = async (name: string, option: string) => {
      const select = await settings.findByRole("combobox", { name });
      await waitFor(() => expect(select).toHaveProperty("disabled", false));
      fireEvent.click(select);
      fireEvent.click(await settings.findByRole("option", { name: option }));
    };
    await settings.findByRole("button", { name: "Oracle session: Oracle" });
    expect(settings.queryByRole("combobox", { name: "Oracle project" })).toBeNull();
    await choose("Oracle session type", "Session per card");
    await settings.findByRole("combobox", { name: "Oracle project" });
    expect(settings.queryByRole("button", { name: /^Oracle session:/ })).toBeNull();
    expect(await settings.findByText("Spawn Gate starts the first available model: model-example-a, then model-example-b.")).toBeTruthy();
    const projects = settings.getByRole("combobox", { name: "Oracle project" });
    await waitFor(() => expect(projects).toHaveProperty("disabled", false));
    fireEvent.click(projects);
    expect(await settings.findByRole("option", { name: "Oracle workspace" })).toBeTruthy();
    expect(settings.queryByRole("option", { name: "Linked project" })).toBeNull();
    fireEvent.click(settings.getByRole("option", { name: "Oracle workspace" }));
    await waitFor(async () => expect(await read()).toMatchObject({ cardProjectId: "proj_oracle" }));
    await choose("Oracle model tier", "fast");
    expect(await settings.findByText("Spawn Gate starts the first available model: model-example-c.")).toBeTruthy();
    await choose("Oracle reasoning", "Extra high");
    await choose("Oracle mode", "Autonomous");
    await waitFor(async () => expect(await read()).toMatchObject({ sessionType: "card", cardProjectId: "proj_oracle", tier: "fast", reasoning: "xhigh", mode: "autonomous" }));
    expect(settings.getByText("The Oracle answers decision questions on the card. Its chat is archived when the card moves to Done or Canceled.")).toBeTruthy();
    await choose("Oracle session type", "Permanent session");
    expect(await settings.findByRole("button", { name: "Oracle session: Oracle" })).toBeTruthy();
    expect(await read()).toMatchObject({ sessionType: "permanent", threadId: "thr_oracle" });
  } finally { cleanup(); await harness.dispose(); }
});

it("shows the UI Oracle rows once it is turned on and corrects the Oracle hint while it answers", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    bb.storage.database().prepare("INSERT INTO oracle_settings(tracker_id, mode, bb_project_id, thread_id, ui_bb_project_id, ui_thread_id) VALUES (?, 'autonomous', 'proj_other', 'thr_oracle', 'proj_other', 'thr_ui')").run(project.id);
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: { threads: { list: async () => [] } } });
    const enabled = await settings.findByRole("switch", { name: "UI Oracle" });
    await waitFor(() => expect(enabled).toHaveProperty("disabled", false));
    expect(enabled.getAttribute("aria-checked")).toBe("false");
    expect(settings.queryByRole("combobox", { name: "UI Oracle mode" })).toBeNull();
    const plain = "The Oracle answers decision questions on the card. Checks, permissions and approvals stay with you.";
    const corrected = "The Oracle answers decision questions on the card. Mockup checks and interface decisions go to the UI Oracle; other checks, permissions and approvals stay with you.";
    expect(await settings.findByText(plain)).toBeTruthy();
    fireEvent.click(enabled);
    const mode = await settings.findByRole("combobox", { name: "UI Oracle mode" });
    await waitFor(() => expect(mode).toHaveProperty("disabled", false));
    expect(mode.textContent).toBe("Test");
    expect(settings.getByText(plain)).toBeTruthy();
    fireEvent.click(mode); fireEvent.click(await settings.findByRole("option", { name: "Autonomous" }));
    expect(await settings.findByText(corrected)).toBeTruthy();
    expect(settings.queryByText(plain)).toBeNull();
    expect(await harness.callRpc("getOracleSettings", { projectId: project.id })).toMatchObject({ mode: "autonomous" });
    expect(await harness.callRpc("getOracleSettings", { projectId: project.id, audience: "ui" })).toMatchObject({ mode: "autonomous", enabled: true });
    fireEvent.click(enabled);
    await waitFor(() => expect(settings.queryByRole("combobox", { name: "UI Oracle mode" })).toBeNull());
    expect(await settings.findByText(plain)).toBeTruthy();
  } finally { cleanup(); await harness.dispose(); }
});

it("promises no Oracle answers while no session or project is selected", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { projects: { list: async () => [] }, plugins: { callRpc: async () => ({ modelTiers: {} }) as never } } });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    harness.sdk.stub("threads.get", async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: "proj_other" }));
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const session = threadSummary({ id: "thr_ui", projectId: "proj_other", title: "Reviewer" });
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: { threads: { list: async () => [session] }, projects: { list: async () => [] } } });
    const choose = async (name: string, option: string) => {
      const select = await settings.findByRole("combobox", { name });
      await waitFor(() => expect(select).toHaveProperty("disabled", false));
      fireEvent.click(select);
      fireEvent.click(await settings.findByRole("option", { name: option }));
    };
    const noSession = "No session selected. Decision questions stay with you.";
    const noUiSession = "No session selected. Mockup checks and interface decisions stay with you.";
    expect(await settings.findByText(noSession)).toBeTruthy();
    expect(settings.getByText("A second session for mockup checks and interface decisions.")).toBeTruthy();
    const enabled = settings.getByRole("switch", { name: "UI Oracle" });
    await waitFor(() => expect(enabled).toHaveProperty("disabled", false));
    fireEvent.click(enabled);
    expect(await settings.findByText(noUiSession)).toBeTruthy();
    await choose("Oracle mode", "Autonomous");
    await choose("UI Oracle mode", "Autonomous");
    await waitFor(() => expect(settings.getByRole("combobox", { name: "UI Oracle mode" }).textContent).toBe("Autonomous"));
    expect(settings.getByText(noSession)).toBeTruthy();
    expect(settings.getByText(noUiSession)).toBeTruthy();

    // With a decision session but no UI one, interface decisions go to neither.
    await harness.callRpc("updateOracleBinding", { projectId: project.id, bbProjectId: "proj_other", threadId: "thr_oracle" });
    await settings.behavior.emitRealtime("projects:changed", {});
    const stays = "The Oracle answers decision questions on the card. Interface decisions, checks, permissions and approvals stay with you.";
    expect(await settings.findByText(stays)).toBeTruthy();

    fireEvent.click(settings.getByRole("button", { name: /^UI Oracle session:/ }));
    fireEvent.click(await within(document.body).findByText("Reviewer"));
    expect(await settings.findByText("The Oracle answers decision questions on the card. Mockup checks and interface decisions go to the UI Oracle; other checks, permissions and approvals stay with you.")).toBeTruthy();
    expect(settings.queryByText(noUiSession)).toBeNull();
    fireEvent.click(settings.getByRole("button", { name: "Remove UI Oracle session" }));
    expect(await settings.findByText(noUiSession)).toBeTruthy();
    expect(await settings.findByText(stays)).toBeTruthy();

    const noProject = "No project selected. Decision questions stay with you.";
    await choose("Oracle session type", "Session per card");
    expect(await settings.findByText(noProject)).toBeTruthy();
    await choose("UI Oracle session type", "Session per card");
    expect(await settings.findByText("No project selected. Mockup checks and interface decisions stay with you.")).toBeTruthy();
    await choose("Oracle mode", "Test");
    expect(settings.getByText(noProject)).toBeTruthy();
  } finally { cleanup(); await harness.dispose(); }
});

function threadSummary(overrides: Parameters<typeof makeThreadResponse>[0]) {
  return {
    ...makeThreadResponse(overrides),
    activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 },
    environmentBranchName: null, environmentHostId: null, environmentIsWorktree: null,
    environmentName: null, environmentPath: null, environmentProviderId: null,
    environmentWorkspaceDisplayKind: "other" as const, hasPendingInteraction: false,
    runtime: { displayStatus: "idle" as const }, pinSortKey: null, queuedWork: "none" as const,
  };
}

it("shows notices off with the hint to choose a manager, saves the manager on pick and lets the owner accept the loss of an unknown notice", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttention(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
    const manager = threadSummary({ id: "thr_example", title: "Release coordinator" });
    const slotOptions: NonNullable<Parameters<typeof renderSlot>[2]> = {
      rpc: Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)])),
      sdk: {
        threads: {
          list: async (input) => {
            if (input?.threadIds?.includes(manager.id)) return [manager];
            if (input?.projectId !== "proj_example" || input.archived !== false) return [];
            return input.offset === 0
              ? Array.from({ length: 100 }, (_, index) => threadSummary({ id: `thr_example_${index}`, title: `Worker ${index}` }))
              : [manager, threadSummary({ id: "thr_noise", title: "Coordination round for a contributor" }), threadSummary({ id: "thr_old", title: "Release coordinator (archived)", archivedAt: 1 })];
          },
        },
      },
    };
    const settings = renderSlot(app.settingsSections[0]!, {}, slotOptions);
    const section = await settings.findByRole("region", { name: "Manager" });
    await waitFor(() => expect(within(section).getByTestId("attention-sender").textContent).toBe("Off"));
    // The owner app's write RPC cannot tell the owner from a raw client, so the copy must not promise that agents are kept out.
    expect(section.textContent).toMatch(/closes without merging/i);
    fireEvent.click(within(section).getByRole("button", { name: "About the manager thread" }));
    expect((await within(document.body).findByText(/the project manager, with a one-use authorization/)).textContent).toMatch(/they are logged/);
    expect(document.body.textContent).not.toMatch(/agents cannot/i);
    expect(within(document.body).getByText(/closed without merging.*other stale states.*card's own session/i)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/repository check/i);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(section.querySelector("details")!.open).toBe(false);
    // The header switch and the reason it cannot be turned on are visible while the disclosure is closed.
    expect(noticesSwitch(section).getAttribute("aria-checked")).toBe("false");
    expect(noticesSwitch(section)).toHaveProperty("disabled", true);
    const hint = within(section).getByTestId("attention-hint");
    expect(hint.textContent).toMatch(/choose a manager/i);
    expect(hint.closest("summary")).not.toBeNull();
    expect(document.getElementById(noticesSwitch(section).getAttribute("aria-describedby")!)).toBe(hint);
    expect(noticesSwitch(section).closest("summary")).toBeNull();
    openDelivery(section);
    expect(within(section).getByTestId("attention-mode").textContent).toMatch(/^Off:.*no notices/i);
    // The explanation sits behind the info button next to the switch: the conditions, then the edge rules.
    fireEvent.click(within(section).getByRole("button", { name: "About stale-status notices" }));
    const explanation = await within(document.body).findByTestId("attention-explanation");
    const conditionItems = [...explanation.querySelectorAll(":scope > ul:first-of-type > li")].map((item) => item.textContent ?? "");
    expect(conditionItems).toHaveLength(5);
    expect(conditionItems[0]).toMatch(/In progress.*no working session/i);
    expect(conditionItems[1]).toMatch(/In review.*no open pull request.*none merged/i);
    expect(conditionItems[2]).toMatch(/In testing.*no open or merged pull request/i);
    expect(conditionItems[3]).toMatch(/In review.*In testing.*cannot read.*pull request/i);
    expect(conditionItems[4]).toMatch(/Bugfix.*closed without merging/i);
    expect(explanation.textContent).toMatch(/ongoing epics.*skipped/i);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    // The mode has no "Changed … from …" line, and a missing manager is a warning that names the cause.
    expect(section.textContent).not.toMatch(/Changed[^.]*from (off|live)/);
    const warning = await within(section).findByTestId("attention-manager-warning");
    expect(warning.textContent).toMatch(/no manager.*choose/i);
    // The warning sits in the disclosure summary, so it stays visible while the disclosure is closed.
    expect(warning.closest("summary")).not.toBeNull();
    fireEvent.click(section.querySelector("summary")!);
    expect(section.querySelector("details")!.open).toBe(false);
    expect(within(section).getByTestId("attention-manager-warning").closest("summary")).not.toBeNull();
    openDelivery(section);
    const picker = within(section).getByRole("button", { name: /^Manager thread:/ });
    expect(picker.textContent).toContain("No manager");
    fireEvent.click(picker);
    const menu = within(document.body);
    fireEvent.change(await menu.findByPlaceholderText(/search.*thread/i), { target: { value: "coordinator" } });
    const match = await menu.findByRole("option", { name: "Release coordinator" });
    expect(menu.queryByRole("option", { name: /archived/ })).toBeNull();
    expect(menu.queryByRole("option", { name: /Coordination round/ })).toBeNull();
    expect(menu.queryByRole("option", { name: "Worker 1" })).toBeNull();
    expect(menu.queryByRole("option", { name: "No manager" })).toBeNull();
    // With no manager set, the pick itself is the save: no confirmation and no Save button.
    fireEvent.click(match);
    expect(within(section).queryByRole("button", { name: "Save" })).toBeNull();
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "updateAttentionManager", input: { projectId: project.id, manager: "thr_example" } }));
    const db = bb.storage.database();
    const readAttention = () => harness.callRpc("getAttentionSettings", { projectId: project.id }) as Promise<{ manager: string | null; unresolvedAttempts: unknown[] }>;
    expect((await readAttention()).manager).toBe("thr_example");
    await waitFor(() => expect(section.textContent).toContain("from no manager"));
    db.prepare("INSERT INTO attention_attempts(attempt_id, tracker_id, kind, generation, batch_id, recipient_thread_id, recipient_source, started_at, outcome, rev) VALUES ('a1', ?, 'stale-status', 1, 'b1', 'thr_example', 'manager', ?, 'unknown', 1)").run(project.id, new Date().toISOString());
    db.prepare("INSERT INTO attention_attempt_items(attempt_id, occurrence_id) VALUES ('a1', 'o1')").run();
    // With a manager chosen, the switch can be turned on.
    await waitFor(() => expect(noticesSwitch(section)).toHaveProperty("disabled", false));
    expect(within(section).queryByTestId("attention-hint")).toBeNull();
    expect(noticesSwitch(section).hasAttribute("aria-describedby")).toBe(false);
    // The unknown notice appears after the next read; while notices are off only Accept the loss is offered.
    await settings.behavior.emitRealtime("settings:changed", { projectId: project.id });
    const unknown = await within(section).findByTestId("attention-unknown");
    expect(unknown.textContent).toMatch(/unknown/i);
    expect(unknown.textContent).toMatch(/never resends.*accept.*lost/i);
    expect(within(unknown).queryByRole("button", { name: "Send again" })).toBeNull();
    // An unresolved delivery is announced in the summary too.
    expect(within(section).getByTestId("attention-unknown-count").closest("summary")).not.toBeNull();
    fireEvent.click(within(section).getByRole("button", { name: "Accept the loss" }));
    await waitFor(async () => expect((await readAttention()).unresolvedAttempts).toEqual([]));
    fireEvent.click(picker);
    fireEvent.click(await menu.findByRole("option", { name: "No manager" }));
    fireEvent.click(await menu.findByRole("button", { name: "Remove manager" }));
    await waitFor(async () => expect((await readAttention()).manager).toBeNull());
    // Clearing the picker saved no manager, and the empty selection displays as "No manager" again.
    await waitFor(() => expect(within(section).getByRole("button", { name: /^Manager thread:/ }).textContent).toContain("No manager"));
    expect((await within(section).findByTestId("attention-manager-warning")).textContent).toContain("No manager chosen");
    // Reopened, the saved empty selection still reads "No manager".
    cleanup();
    const reopened = renderSlot(app.settingsSections[0]!, {}, slotOptions);
    const again = await reopened.findByRole("region", { name: "Manager" });
    await waitFor(() => expect(within(again).getByRole("button", { name: /^Manager thread:/ }).textContent).toContain("No manager"));
    expect((await within(again).findByTestId("attention-manager-warning")).textContent).toContain("No manager chosen");
  } finally { cleanup(); await harness.dispose(); }
});

it("follows archive, unarchive and delete events of the manager in the open view without reopening", async () => {
  const thread = { archivedAt: null as number | null, failing: false };
  const { bb, harness } = createFakePluginHost({
    pluginId: "work-board",
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          if (thread.failing) throw new Error("backend unavailable");
          return makeThreadResponse({ id: threadId, ...(thread.archivedAt ? { archivedAt: thread.archivedAt } : {}) });
        },
      },
    } as never,
  });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttention(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
    bb.storage.database().prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, 'thr_example', ?, NULL)").run(project.id, new Date().toISOString());
    const settings = renderSlot(app.settingsSections[0]!, {}, {
      rpc: Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)])),
      sdk: { threads: { list: async () => [] } },
    });
    const section = await settings.findByRole("region", { name: "Manager" });
    await within(section).findByTestId("attention-sender");
    expect(within(section).queryByTestId("attention-manager-warning")).toBeNull();
    // The host's realtime signals are handed to the mounted view, as the platform does for a subscribed slot.
    let delivered = harness.realtimeSignals.length;
    const deliver = async () => {
      for (const signal of harness.realtimeSignals.slice(delivered)) if (signal.channel === "projects:changed" || signal.channel === "settings:changed") await settings.behavior.emitRealtime(signal.channel, signal.payload as never);
      delivered = harness.realtimeSignals.length;
    };
    const event = (type: "thread.archived" | "thread.unarchived" | "thread.deleted") => harness.emitThreadEvent(type, { thread: makeThreadResponse({ id: "thr_example" }) as never });
    const warning = () => within(section).queryByTestId("attention-manager-warning")?.textContent ?? null;
    thread.archivedAt = 1;
    await event("thread.archived");
    await deliver();
    await waitFor(() => expect(warning()).toMatch(/archived.*choose/i));
    thread.archivedAt = null;
    await event("thread.unarchived");
    await deliver();
    await waitFor(() => expect(warning()).toBeNull());
    thread.failing = true;
    await event("thread.deleted");
    await deliver();
    await waitFor(() => expect(warning()).toMatch(/deleted.*choose/i));
  } finally { cleanup(); await harness.dispose(); }
});

it("shows On and Switching off with their copy, offers Send again only when the notice can still be sent, and never mentions the removed modes", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const db = bb.storage.database();
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
    db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, 'thr_example', ?, NULL)").run(project.id, new Date().toISOString());
    db.prepare("INSERT INTO attention_modes (tracker_id, kind, bound_tracker_id, bound_bb_project_id, effective_mode, effective_generation) VALUES (?, 'stale-status', ?, 'proj_example', 'live', 1)").run(project.id, project.id);
    registerAttention(bb);
    const settings = renderSlot(app.settingsSections[0]!, {}, {
      rpc: Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)])),
      sdk: { threads: { list: async () => [] } },
    });
    const section = await settings.findByRole("region", { name: "Manager" });
    await waitFor(() => expect(within(section).getByTestId("attention-sender").textContent).toBe("On"));
    openDelivery(section);
    expect(within(section).getByTestId("attention-mode").textContent).toMatch(/^On:.*manager/i);
    expect(noticesSwitch(section).getAttribute("aria-checked")).toBe("true");
    expect(noticesSwitch(section)).toHaveProperty("disabled", false);
    // An unknown notice whose card is still stale and past its grace can be sent again.
    db.prepare("INSERT INTO manager_attention(id, tracker_id, task_id, task_key, kind, signal, first_seen_at, eligible_at, created_rev, rev) VALUES ('o1', ?, 'task_example', 'ALP-1', 'stale-status', 'closed_unmerged_pr', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', 1, 1)").run(project.id);
    db.prepare("INSERT INTO attention_attempts(attempt_id, tracker_id, kind, generation, batch_id, recipient_thread_id, recipient_source, started_at, outcome, rev) VALUES ('a1', ?, 'stale-status', 1, 'b1', 'thr_example', 'manager', ?, 'unknown', 2)").run(project.id, new Date().toISOString());
    db.prepare("INSERT INTO attention_attempt_items(attempt_id, occurrence_id) VALUES ('a1', 'o1')").run();
    await settings.behavior.emitRealtime("settings:changed", { projectId: project.id });
    const unknown = await within(section).findByTestId("attention-unknown");
    expect(unknown.textContent).toMatch(/never resends.*send again.*lost/i);
    expect(within(unknown).getByRole("button", { name: "Send again" })).toBeTruthy();
    expect(within(unknown).getByRole("button", { name: "Accept the loss" })).toBeTruthy();
    // Switching off while a notice is being sent.
    db.prepare("UPDATE attention_modes SET requested_mode='shadow', requested_generation=2, transition_token='tok_example', transition_direction='to_shadow', transition_state='preparing' WHERE tracker_id=?").run(project.id);
    await settings.behavior.emitRealtime("settings:changed", { projectId: project.id });
    await waitFor(() => expect(within(section).getByTestId("attention-sender").textContent).toBe("Switching off"));
    expect(within(section).getByTestId("attention-mode").textContent).toMatch(/^Switching off:.*still being sent/i);
    expect(noticesSwitch(section).getAttribute("aria-checked")).toBe("false");
    expect(noticesSwitch(section)).toHaveProperty("disabled", true);
    expect(within(section).queryByRole("button", { name: "Send again" })).toBeNull();
    expect(section.textContent).not.toMatch(/sweep|shadow|go live|parity/i);
  } finally { cleanup(); await harness.dispose(); }
});

it("turns notices on and off from the header switch without opening the disclosure", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttention(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
    bb.storage.database().prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, 'thr_example', ?, NULL)").run(project.id, new Date().toISOString());
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "proj_example", status: "idle" } as never));
    const settings = renderSlot(app.settingsSections[0]!, {}, {
      rpc: Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)])),
      sdk: { threads: { list: async () => [] } },
    });
    const section = await settings.findByRole("region", { name: "Manager" });
    await waitFor(() => expect(noticesSwitch(section)).toHaveProperty("disabled", false));
    const details = section.querySelector("details")!;
    expect(within(section).queryByTestId("attention-hint")).toBeNull();
    fireEvent.click(noticesSwitch(section));
    await waitFor(() => expect(within(section).getByTestId("attention-sender").textContent).toBe("On"));
    expect(noticesSwitch(section).getAttribute("aria-checked")).toBe("true");
    expect(details.open).toBe(false);
    expect(within(section).getByTestId("save-status").textContent).toBe("Saved");
    fireEvent.click(noticesSwitch(section));
    await waitFor(() => expect(within(section).getByTestId("attention-sender").textContent).toBe("Off"));
    expect(details.open).toBe(false);
    expect(settings.rpcCalls.filter((call) => call.method === "updateAttentionMode").map((call) => call.input)).toEqual([
      { projectId: project.id, mode: "live" }, { projectId: project.id, mode: "off" },
    ]);
  } finally { cleanup(); await harness.dispose(); }
});

it("confirms replacing or clearing a set manager, writes once on accept, and keeps the stored manager on cancel or rejection", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttention(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
    const db = bb.storage.database();
    db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, 'thr_example', ?, NULL)").run(project.id, new Date().toISOString());
    const threads = [threadSummary({ id: "thr_example", title: "Release coordinator" }), threadSummary({ id: "thr_example_2", title: "Second coordinator" })];
    let reject = false;
    const rpc: Record<string, (input: unknown) => unknown> = Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)]));
    rpc.updateAttentionManager = async (input) => {
      if (reject) throw new Error("Manager change refused");
      return harness.callRpc("updateAttentionManager", input);
    };
    const settings = renderSlot(app.settingsSections[0]!, {}, {
      rpc,
      sdk: { threads: { list: async (input) => (input?.threadIds ? threads.filter((thread) => input.threadIds!.includes(thread.id)) : input?.projectId === "proj_example" ? threads : []) } },
    });
    const section = await settings.findByRole("region", { name: "Manager" });
    const picker = () => within(section).getByRole("button", { name: /^Manager thread:/ });
    const menu = within(document.body);
    const writes = () => settings.rpcCalls.filter((call) => call.method === "updateAttentionManager");
    const choose = async (name: string) => {
      fireEvent.click(picker());
      fireEvent.click(await menu.findByRole("option", { name }));
    };
    await waitFor(() => expect(picker().textContent).toContain("Release coordinator"));
    // Picking the current manager again does nothing.
    await choose("Release coordinator");
    expect(menu.queryByRole("dialog")).toBeNull();
    expect(writes()).toHaveLength(0);
    // Cancel keeps the stored manager.
    await choose("Second coordinator");
    const dialog = await menu.findByRole("dialog", { name: "Replace the manager thread?" });
    expect(dialog.textContent).toMatch(/Release coordinator.*Second coordinator/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(menu.queryByRole("dialog")).toBeNull());
    expect(writes()).toHaveLength(0);
    expect(picker().textContent).toContain("Release coordinator");
    const readManager = async () => ((await harness.callRpc("getAttentionSettings", { projectId: project.id })) as { manager: string | null }).manager;
    // A rejected write shows why and keeps the stored manager.
    reject = true;
    await choose("Second coordinator");
    fireEvent.click(await menu.findByRole("button", { name: "Replace manager" }));
    expect((await within(section).findByRole("alert")).textContent).toMatch(/^Failed: Manager change refused/);
    expect(picker().textContent).toContain("Release coordinator");
    expect(await readManager()).toBe("thr_example");
    // Accepting writes exactly once.
    reject = false;
    const before = writes().length;
    await choose("Second coordinator");
    fireEvent.click(await menu.findByRole("button", { name: "Replace manager" }));
    await waitFor(async () => expect(await readManager()).toBe("thr_example_2"));
    expect(writes().slice(before)).toEqual([{ method: "updateAttentionManager", input: { projectId: project.id, manager: "thr_example_2" } }]);
    await waitFor(() => expect(picker().textContent).toContain("Second coordinator"));
    // Clearing to no manager asks too and stores null.
    await choose("No manager");
    expect((await menu.findByRole("dialog", { name: "Remove the manager thread?" })).textContent).toContain("to No manager");
    fireEvent.click(menu.getByRole("button", { name: "Remove manager" }));
    await waitFor(async () => expect(await readManager()).toBeNull());
    expect(writes().at(-1)).toEqual({ method: "updateAttentionManager", input: { projectId: project.id, manager: null } });
  } finally { cleanup(); await harness.dispose(); }
});

it("keeps the picker locked until the refreshed manager lands, so a second pick asks to replace it", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttention(bb);
    store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
    const threads = [threadSummary({ id: "thr_example", title: "Release coordinator" }), threadSummary({ id: "thr_example_2", title: "Second coordinator" })];
    const rpc: Record<string, (input: unknown) => unknown> = Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)]));
    let hold: Promise<void> | null = null;
    rpc.getAttentionSettings = async (input) => { const gate = hold; if (gate) await gate; return harness.callRpc("getAttentionSettings", input); };
    const settings = renderSlot(app.settingsSections[0]!, {}, {
      rpc,
      sdk: { threads: { list: async (input) => (input?.threadIds ? threads.filter((thread) => input.threadIds!.includes(thread.id)) : input?.projectId === "proj_example" ? threads : []) } },
    });
    const section = await settings.findByRole("region", { name: "Manager" });
    const picker = () => within(section).getByRole("button", { name: /^Manager thread:/ });
    const menu = within(document.body);
    const writes = () => settings.rpcCalls.filter((call) => call.method === "updateAttentionManager");
    await waitFor(() => expect(picker().textContent).toContain("No manager"));
    let release!: () => void;
    hold = new Promise((resolve) => { release = resolve; });
    fireEvent.click(picker());
    fireEvent.click(await menu.findByRole("option", { name: "Release coordinator" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    // The refresh is still out: the picker cannot be used yet.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(picker().hasAttribute("disabled")).toBe(true);
    hold = null;
    release();
    await waitFor(() => expect(picker().hasAttribute("disabled")).toBe(false));
    await waitFor(() => expect(picker().textContent).toContain("Release coordinator"));
    fireEvent.click(picker());
    fireEvent.click(await menu.findByRole("option", { name: "Second coordinator" }));
    expect((await menu.findByRole("dialog", { name: "Replace the manager thread?" })).textContent).toMatch(/Release coordinator.*Second coordinator/);
    expect(writes()).toHaveLength(1);
  } finally { cleanup(); await harness.dispose(); }
});

it("keeps an acknowledged manager and PR value when the read after the write fails, so a replacement still asks first", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttention(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
    const threads = [threadSummary({ id: "thr_example", title: "Release coordinator" }), threadSummary({ id: "thr_example_2", title: "Second coordinator" })];
    const rpc: Record<string, (input: unknown) => unknown> = Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)]));
    let failReads = false;
    rpc.getAttentionSettings = async (input) => { if (failReads) throw new Error("Read failed"); return harness.callRpc("getAttentionSettings", input); };
    rpc["config.get"] = async (input) => { if (failReads) throw new Error("Read failed"); return harness.callRpc("config.get", input); };
    const settings = renderSlot(app.settingsSections[0]!, {}, {
      rpc,
      sdk: { threads: { list: async (input) => (input?.threadIds ? threads.filter((thread) => input.threadIds!.includes(thread.id)) : input?.projectId === "proj_example" ? threads : []) } },
    });
    const section = await settings.findByRole("region", { name: "Manager" });
    const picker = () => within(section).getByRole("button", { name: /^Manager thread:/ });
    const git = await settings.findByRole("region", { name: "Git and pull requests" });
    const lifecycle = () => within(git).getByRole("switch", { name: "PR lifecycle messages" });
    const menu = within(document.body);
    await waitFor(() => expect(picker().textContent).toContain("No manager"));
    await waitFor(() => expect(lifecycle().hasAttribute("disabled")).toBe(false));
    failReads = true;
    fireEvent.click(picker());
    fireEvent.click(await menu.findByRole("option", { name: "Release coordinator" }));
    await waitFor(() => expect(picker().hasAttribute("disabled")).toBe(false));
    await waitFor(() => expect(picker().textContent).toContain("Release coordinator"));
    fireEvent.click(picker());
    fireEvent.click(await menu.findByRole("option", { name: "Second coordinator" }));
    expect(await menu.findByRole("dialog", { name: "Replace the manager thread?" })).toBeTruthy();
    expect(settings.rpcCalls.filter((call) => call.method === "updateAttentionManager")).toHaveLength(1);
    fireEvent.click(menu.getByRole("button", { name: "Cancel" }));
    fireEvent.click(lifecycle());
    await waitFor(() => expect(prEventSettings(bb.storage.database(), project.id).events).toBe("off"));
    await waitFor(() => expect(lifecycle().hasAttribute("disabled")).toBe(false));
    expect(lifecycle().getAttribute("aria-checked")).toBe("false");
  } finally { cleanup(); await harness.dispose(); }
});

it("offers restoration for the current self-appointment and applies it only after confirmation", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) =>
      makeThreadResponse({ id: threadId, projectId: "proj_example" }));
    registerAttention(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue", linkedBbProjectId: "proj_example" });
    const tool = harness.inspection.registrations.agentTools.find(({ name }) => name === "work_board_claim_manager")!;
    expect(await tool.execute({}, { threadId: "thr_successor", projectId: "proj_example", signal: new AbortController().signal })).toMatch(/now the Work Board manager/);
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)]));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: { threads: { list: async () => [] } } });
    const section = await settings.findByRole("region", { name: "Manager" });
    const restore = await within(section).findByRole("button", { name: "Restore previous manager" });
    fireEvent.click(restore);
    const dialog = within(await settings.findByRole("dialog", { name: "Restore the previous manager assignment?" }));
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(await harness.callRpc("config.get", { projectId: project.id, key: "manager" })).toMatchObject({ values: { manager: "thr_successor" } });
    fireEvent.click(restore);
    fireEvent.click(within(await settings.findByRole("dialog")).getByRole("button", { name: "Restore manager" }));
    await waitFor(() => expect(within(section).queryByRole("button", { name: "Restore previous manager" })).toBeNull());
    expect(await harness.callRpc("config.get", { projectId: project.id, key: "manager" })).toMatchObject({ values: { manager: null } });
  } finally { await harness.dispose(); }
});

it("saves the stopped-lead switch and its minutes on their own", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttention(bb);
    const project = store.tasks.createProject({ name: "Project", prefix: "EXA", color: "blue" });
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)]));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: { threads: { list: async () => [] } } });
    const section = await settings.findByRole("region", { name: "Manager" });
    const toggle = await within(section).findByRole("switch", { name: "Remind stopped leads" });
    await waitFor(() => expect(toggle).toHaveProperty("disabled", false));
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    const minutes = within(section).getByRole("spinbutton", { name: "Stopped-lead minutes" });
    await waitFor(() => expect(minutes).toHaveProperty("value", "10"));
    fireEvent.change(minutes, { target: { value: "0" } });
    fireEvent.blur(minutes);
    expect(within(section).getByText(/whole number from 1 to 1440/)).toBeTruthy();
    expect(store.tasks.getProject(project.id)!.leadIdleMinutes).toBe(10);
    fireEvent.change(minutes, { target: { value: "25" } });
    fireEvent.keyDown(minutes, { key: "Enter" });
    await waitFor(() => expect(store.tasks.getProject(project.id)!.leadIdleMinutes).toBe(25));
    fireEvent.click(toggle);
    await waitFor(() => expect(store.tasks.getProject(project.id)!.leadIdleNotices).toBe("off"));
    await waitFor(() => expect(within(section).queryByRole("spinbutton", { name: "Stopped-lead minutes" })).toBeNull());
  } finally { await harness.dispose(); }
});
