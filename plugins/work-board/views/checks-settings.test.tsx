// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "../api";
import { registerChecks } from "../checks/rpc";
import { checksService } from "../checks/service";
import { getChecksEnvironment } from "../global-settings";
import { tasksRpcContract } from "../shared/contract";

window.matchMedia ??= (media: string) => ({ matches: false, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
Element.prototype.scrollIntoView ??= () => {};
window.PointerEvent ??= window.MouseEvent as typeof PointerEvent;
Element.prototype.setPointerCapture ??= () => {};

const app = await loadPluginApp(() => import("../app"));
afterEach(() => { cleanup(); vi.useRealTimers(); window.localStorage.clear(); });
const waitUntil = async <T,>(check: () => Promise<T> | T, maxMs = 8_000): Promise<T> => {
  let lastError: unknown;
  for (let elapsed = 0; elapsed <= maxMs; elapsed += 50) {
    try { return await check(); } catch (error) { lastError = error; }
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  }
  throw lastError;
};
const wait = <T,>(check: () => Promise<T> | T, timeout = 8_000): Promise<T> =>
  vi.isFakeTimers() ? waitUntil(check, timeout) : waitFor(check, { timeout });
const tick = async (ms: number) => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
};

it("saves the changed fields when focus leaves a field, with no Apply, lets the owner enable the runner, and offers Retry and Reset where they apply", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { plugins: { list: async () => ({ plugins: [] }) } } as never });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerChecks(bb);
    await getChecksEnvironment(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)]));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    const section = await settings.findByRole("region", { name: "Repository checks" });
    const enabled = await within(section).findByRole("switch", { name: "Run repository checks" });
    expect(enabled.getAttribute("aria-checked")).toBe("false");
    expect(section.textContent).not.toContain("Runner paths: General");
    fireEvent.click(enabled);
    await waitFor(() => expect(within(section).getByRole("alert").textContent).toMatch(/^Failed: .*Set branch and script/));
    expect(enabled.getAttribute("aria-checked")).toBe("false");
    expect(within(section).queryByRole("button", { name: "Apply" })).toBeNull();
    expect(within(section).queryByRole("button", { name: /^Discard/ })).toBeNull();
    // Each field reads label, input, hint.
    const branch = within(section).getByLabelText("Branch");
    const branchHint = document.getElementById(branch.getAttribute("aria-describedby")!)!;
    expect(branchHint).toBeTruthy();
    expect(branch.compareDocumentPosition(branchHint) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(branchHint.textContent).toMatch(/main/i);
    const repository = within(section).getByLabelText("Repository");
    const remote = "git@example.com:owner/process.git";
    fireEvent.click(within(section).getByRole("button", { name: "About Repository checks" }));
    expect((await within(document.body).findByText(/unless Repository is set/)).textContent).toMatch(/Git remote.*unless Repository/i);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.change(repository, { target: { value: remote } });
    fireEvent.change(branch, { target: { value: "main" } });
    fireEvent.change(within(section).getByLabelText("Script"), { target: { value: "checks/run.py" } });
    fireEvent.change(within(section).getByLabelText("Arguments"), { target: { value: '["--root","{manager}"]' } });
    // Unsaved edits never lock the switch, and nothing is sent until a field is left.
    expect(within(section).getByRole("switch", { name: "Run repository checks" }).hasAttribute("disabled")).toBe(false);
    expect(settings.rpcCalls.some((call) => call.method === "checks.configPatch")).toBe(false);
    fireEvent.blur(within(section).getByLabelText("Arguments"));
    await waitFor(() => expect(checksService(bb).status(project.id).config).toMatchObject({ remote, branch: "main", script: "checks/run.py", args: ["--root", "{manager}"] }));
    // One call with the changed fields.
    expect(settings.rpcCalls.filter((call) => call.method === "checks.configPatch")).toEqual([
      { method: "checks.configPatch", input: { projectId: project.id, patch: { remote, branch: "main", script: "checks/run.py", args: ["--root", "{manager}"] } } },
    ]);
    expect(settings.rpcCalls.some((call) => call.method === "updateChecksSetting")).toBe(false);
    fireEvent.change(repository, { target: { value: "" } });
    fireEvent.blur(repository);
    await waitFor(() => expect(checksService(bb).status(project.id).config.remote).toBeNull());
    expect(settings.rpcCalls.filter((call) => call.method === "checks.configPatch").at(-1)?.input).toEqual({ projectId: project.id, patch: { remote: null } });
    await waitFor(() => expect(within(section).getByRole("switch", { name: "Run repository checks" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(within(section).getByRole("switch", { name: "Run repository checks" }));
    await waitFor(() => expect(checksService(bb).status(project.id).config.enabled).toBe(true));
    fireEvent.click(within(section).getByRole("button", { name: "About Run repository checks" }));
    expect(await within(document.body).findByText(/owner-only convention/)).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    // An unknown delivery offers Retry; state recorded for another bb project offers Reset once the runner is off.
    const db = bb.storage.database();
    db.prepare("INSERT INTO checks_delivery(tracker_id, report_id, pending_project, pending_exit, pending_tick, pending_body, pending_at) VALUES (?, 'rpt', 'proj_example', 1, 't', 'x', ?)").run(project.id, new Date().toISOString());
    db.prepare("INSERT INTO checks_attempts(attempt_id, tracker_id, report_id, tick_id, bb_project_id, manager_thread_id, marker, started_at, outcome) VALUES ('a', ?, 'rpt', 't', 'proj_example', 'thr_example', 'm', ?, 'unknown')").run(project.id, new Date().toISOString());
    await harness.callRpc("updateChecksEnabled", { projectId: project.id, enabled: false });
    // The out-of-band rows above are shown after the next refresh, which any saved setting triggers.
    const refresh = () => fireEvent.click(within(section).getByRole("switch", { name: "Snapshots" }));
    refresh();
    fireEvent.click(within(await within(section).findByTestId("checks-retry")).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(JSON.parse((db.prepare("SELECT value FROM checks_state WHERE tracker_id=?").get(project.id) as { value: string }).value).retryReportId).toBe("rpt"));
    expect(checksService(bb).status(project.id).pending?.attempts.map((a) => a.outcome)).toEqual(["unknown"]);
    db.prepare("DELETE FROM checks_delivery").run();
    db.prepare("INSERT INTO checks_delivery(tracker_id, committed, committed_project) VALUES (?, x'7b7d', 'proj_old')").run(project.id);
    refresh();
    await waitFor(() => expect(within(section).queryByTestId("checks-retry")).toBeNull());
    const mismatch = await within(section).findByTestId("checks-mismatch");
    expect(mismatch.textContent).toMatch(/proj_old.*reset/i);
    fireEvent.click(within(mismatch).getByRole("button", { name: "Reset state" }));
    await waitFor(() => expect(checksService(bb).status(project.id).stateMismatch).toBeNull());
    await waitFor(() => expect(within(section).queryByTestId("checks-mismatch")).toBeNull());
  } finally { await harness.dispose(); }
});

const setup = async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { plugins: { list: async () => ({ plugins: [] }) } } as never });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  registerChecks(bb);
  await getChecksEnvironment(bb);
  const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
  const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)]));
  return { bb, harness, store, project, rpc };
};

it("sends the valid changed fields and keeps a field that does not parse as a draft with its error", async () => {
  const { bb, harness, project, rpc } = await setup();
  try {
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    const section = await settings.findByRole("region", { name: "Repository checks" });
    await within(section).findByLabelText("Branch");
    fireEvent.change(within(section).getByLabelText("Branch"), { target: { value: "main" } });
    fireEvent.change(within(section).getByLabelText("Interval (minutes)"), { target: { value: "5000" } });
    fireEvent.change(within(section).getByLabelText("Arguments"), { target: { value: '["--root"' } });
    fireEvent.blur(within(section).getByLabelText("Arguments"));
    await waitFor(() => expect(checksService(bb).status(project.id).config).toMatchObject({ branch: "main", intervalMinutes: 10 }));
    expect(settings.rpcCalls.filter((call) => call.method === "checks.configPatch").map((call) => call.input)).toEqual([{ projectId: project.id, patch: { branch: "main" } }]);
    const alerts = within(section).getAllByRole("alert").map((node) => node.textContent ?? "");
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toMatch(/JSON array/i);
    expect(alerts[1]).toMatch(/1 to 1440/);
    expect((within(section).getByLabelText("Interval (minutes)") as HTMLInputElement).value).toBe("5000");
    expect((within(section).getByLabelText("Arguments") as HTMLInputElement).value).toBe('["--root"');
    // Correcting a field sends it, and its error goes.
    fireEvent.change(within(section).getByLabelText("Interval (minutes)"), { target: { value: "5" } });
    fireEvent.blur(within(section).getByLabelText("Interval (minutes)"));
    await waitFor(() => expect(checksService(bb).status(project.id).config.intervalMinutes).toBe(5));
    await waitFor(() => expect(within(section).getAllByRole("alert")).toHaveLength(1));
  } finally { cleanup(); await harness.dispose(); }
});

it("keeps the drafts and the enabled state apart: a concurrent disable is kept, and the patch never writes enabled", async () => {
  const { bb, harness, project, rpc } = await setup();
  try {
    checksService(bb).setFields(project.id, { branch: "main", script: "checks/run.py" });
    await checksService(bb).setEnabled(project.id, true);
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    const section = await settings.findByRole("region", { name: "Repository checks" });
    const enabled = () => within(section).getByRole("switch", { name: "Run repository checks" });
    await waitFor(() => expect(enabled().getAttribute("aria-checked")).toBe("true"));
    fireEvent.change(within(section).getByLabelText("Timeout (seconds)"), { target: { value: "60" } });
    // Disabling stays available with unsaved edits.
    expect(enabled().hasAttribute("disabled")).toBe(false);
    await harness.callRpc("updateChecksEnabled", { projectId: project.id, enabled: false });
    await settings.behavior.emitRealtime("projects:changed", { projectId: project.id });
    await waitFor(() => expect(enabled().getAttribute("aria-checked")).toBe("false"));
    expect((within(section).getByLabelText("Timeout (seconds)") as HTMLInputElement).value).toBe("60");
    fireEvent.blur(within(section).getByLabelText("Timeout (seconds)"));
    await waitFor(() => expect(checksService(bb).status(project.id).config.timeoutSeconds).toBe(60));
    expect(checksService(bb).status(project.id).config.enabled).toBe(false);
    // Snapshots is a switch that saves at once.
    fireEvent.click(within(section).getByRole("switch", { name: "Snapshots" }));
    await waitFor(() => expect(checksService(bb).status(project.id).config.snapshots).toBe(true));
  } finally { cleanup(); await harness.dispose(); }
});

it("restores the stored switch state when enabling is refused by another owner", async () => {
  const { bb, harness, store, project, rpc } = await setup();
  try {
    checksService(bb).setFields(project.id, { branch: "main", script: "checks/run.py" });
    const other = store.tasks.createProject({ name: "Beta", prefix: "BET", color: "red", linkedBbProjectId: "proj_example" });
    checksService(bb).setFields(other.id, { branch: "main", script: "checks/run.py" });
    await checksService(bb).setEnabled(other.id, true);
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    const section = await settings.findByRole("region", { name: "Repository checks" });
    const enabled = () => within(section).getByRole("switch", { name: "Run repository checks" });
    await waitFor(() => expect(enabled().hasAttribute("disabled")).toBe(false));
    fireEvent.click(enabled());
    expect((await within(section).findByRole("alert")).textContent).toMatch(/belong to tracker BET/);
    expect(enabled().getAttribute("aria-checked")).toBe("false");
    expect(checksService(bb).status(project.id).config.enabled).toBe(false);
  } finally { cleanup(); await harness.dispose(); }
});

it("collapses the last-run report and keeps errors outside the disclosure", async () => {
  const { harness, project, rpc } = await setup();
  try {
    const status = await rpc.getChecksStatus!({ projectId: project.id }) as Record<string, unknown>;
    const at = Date.now() - 60_000;
    rpc.getChecksStatus = async () => ({
      ...status, lastRun: at, exitCode: 2, error: "Repository refresh failed",
      alerts: [{ key: "OPEN EXA-1", at, state: "sent" }],
      findings: { at, exit: 0, body: "ANSWER EXA-2 The owner accepted." },
    });
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    const summary = await settings.findByText(/Last run .* · 1 alert/);
    const report = summary.closest("details")!;
    expect(report.open).toBe(false);
    expect(report.contains(settings.getByText("Repository refresh failed"))).toBe(false);
    expect(report.contains(settings.getByTestId("checks-alerts"))).toBe(true);
    fireEvent.click(summary);
    expect(report.open).toBe(true);
    expect(within(report).getByTestId("checks-findings").textContent).toBe("ANSWER EXA-2 The owner accepted.");
  } finally { cleanup(); await harness.dispose(); }
});

it("shows the manager thread's title, not its id, as the recipient of the last report", async () => {
  const { harness, project, rpc } = await setup();
  try {
    const rows = await rpc.getChecksStatus!({ projectId: project.id }) as Record<string, unknown>;
    rpc.getChecksStatus = async () => ({ ...rows, lastDelivery: { at: Date.now(), to: "thr_example", receipt: null, reportId: null, tickId: null } });
    const settings = renderSlot(app.settingsSections[0]!, {}, {
      rpc, sdk: { threads: { list: async () => [makeThreadResponse({ id: "thr_example", title: "Release coordinator" })] } } as never,
    });
    const status = await settings.findByTestId("checks-status");
    await waitFor(() => expect(status.textContent).toMatch(/Release coordinator.*recorded/i));
    expect(status.textContent).not.toContain("thr_example");
  } finally { cleanup(); await harness.dispose(); }
});

// The Repository checks card with its runner-paths block open, once the native values have loaded.
async function openRunner(settings: ReturnType<typeof renderSlot>) {
  const section = await wait(() => settings.getByRole("region", { name: "Repository checks" }));
  fireEvent.click(within(section).getByText(/Runner paths/i));
  const cli = within(section).getByLabelText("BB CLI absolute path") as HTMLInputElement;
  const path = within(section).getByLabelText("Script PATH") as HTMLInputElement;
  await wait(() => expect(cli.disabled).toBe(false));
  return { section, cli, path };
}
const runnerWrites = (settings: ReturnType<typeof renderSlot>) => settings.rpcCalls.filter((call) => call.method === "globalSettings.set").map((call) => call.input);

it("saves the runner paths of all projects from the Repository checks card on blur or Enter only, never an invalid bb path", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { bb, harness, rpc } = await setup();
  try {
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, settings: {} });
    const section = await wait(() => settings.getByRole("region", { name: "Repository checks" }));
    const runner = within(section).getByText(/Runner paths/i).closest("details")!;
    expect(runner.open).toBe(false);
    expect(runner.textContent).toMatch(/all projects/i);
    const { cli, path } = await openRunner(settings);
    // A relative path shows its error and is never sent.
    fireEvent.change(cli, { target: { value: "bin/bb" } });
    expect(within(runner).getByRole("alert").textContent).toMatch(/absolute path/);
    fireEvent.blur(cli);
    fireEvent.keyDown(cli, { key: "Enter" });
    // A valid prefix typed during a pause is not sent either: only leaving the field or Enter saves.
    fireEvent.change(cli, { target: { value: "/opt" } });
    expect(within(runner).queryByRole("alert")).toBeNull();
    await tick(1000);
    expect(runnerWrites(settings)).toEqual([]);
    fireEvent.change(cli, { target: { value: "/opt/bin/bb" } });
    fireEvent.keyDown(cli, { key: "Enter" });
    await wait(async () => expect(await getChecksEnvironment(bb)).toEqual({ bbCli: "/opt/bin/bb", runtimePath: "" }));
    await wait(() => expect(within(section).getByTestId("save-status").textContent).toBe("Saved"));
    fireEvent.change(path, { target: { value: "/usr/bin" } });
    fireEvent.blur(path);
    await wait(async () => expect(await getChecksEnvironment(bb)).toEqual({ bbCli: "/opt/bin/bb", runtimePath: "/usr/bin" }));
    // Each write names the stored value it was edited from.
    expect(runnerWrites(settings)).toEqual([
      { values: { checksBbCli: "/opt/bin/bb" }, expected: { checksBbCli: "" } },
      { values: { checksRuntimePath: "/usr/bin" }, expected: { checksRuntimePath: "" } },
    ]);
  } finally { cleanup(); await harness.dispose(); }
});

it("refuses a runner path changed in another window since the edit started, keeps the edit, and Reload shows the stored value", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { bb, harness, rpc } = await setup();
  try {
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, settings: {} });
    const { section, path } = await openRunner(settings);
    fireEvent.change(path, { target: { value: "/usr/bin" } });
    await harness.callRpc("globalSettings.set", { values: { checksRuntimePath: "/opt/other" } });
    fireEvent.blur(path);
    const conflict = await wait(() => within(section).getByTestId("runner-conflict"));
    expect(conflict.textContent).toMatch(/^Changed elsewhere/);
    expect((await getChecksEnvironment(bb)).runtimePath).toBe("/opt/other");
    expect(path.value).toBe("/usr/bin");
    expect(within(section).queryByTestId("save-status")).toBeNull();
    // Leaving the field again writes nothing while the conflict stands.
    fireEvent.blur(path);
    await tick(200);
    expect(runnerWrites(settings)).toHaveLength(1);
    fireEvent.click(within(conflict).getByRole("button", { name: "Reload" }));
    await wait(() => expect(path.value).toBe("/opt/other"));
    expect(within(section).queryByTestId("runner-conflict")).toBeNull();
    // A new edit is built on the reloaded value.
    fireEvent.change(path, { target: { value: "/usr/bin" } });
    fireEvent.blur(path);
    await wait(async () => expect((await getChecksEnvironment(bb)).runtimePath).toBe("/usr/bin"));
    expect(runnerWrites(settings).at(-1)).toEqual({ values: { checksRuntimePath: "/usr/bin" }, expected: { checksRuntimePath: "/opt/other" } });
  } finally { cleanup(); await harness.dispose(); }
});

it("disables a runner field while its write is in flight and writes nothing over it; a revert after it is written", async () => {
  const { bb, harness, rpc } = await setup();
  try {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const write = rpc["globalSettings.set"]!;
    let first = true;
    rpc["globalSettings.set"] = async (input: unknown) => { if (first) { first = false; await held; } return write(input); };
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, settings: {} });
    const { section, cli, path } = await openRunner(settings);
    fireEvent.change(path, { target: { value: "/a" } });
    fireEvent.keyDown(path, { key: "Enter" });
    await waitFor(() => expect(path.matches(":disabled")).toBe(true));
    // Enter, then the blur it causes, send one write; the other field stays editable.
    fireEvent.blur(path);
    expect(cli.matches(":disabled")).toBe(false);
    expect(runnerWrites(settings)).toHaveLength(1);
    release();
    await waitFor(() => expect(path.matches(":disabled")).toBe(false));
    await waitFor(() => expect(within(section).getByTestId("save-status").textContent).toBe("Saved"));
    expect(path.value).toBe("/a");
    fireEvent.change(path, { target: { value: "" } });
    fireEvent.blur(path);
    await waitFor(() => expect(runnerWrites(settings)).toHaveLength(2));
    await waitFor(async () => expect((await getChecksEnvironment(bb)).runtimePath).toBe(""));
    expect(runnerWrites(settings)).toEqual([
      { values: { checksRuntimePath: "/a" }, expected: { checksRuntimePath: "" } },
      { values: { checksRuntimePath: "" }, expected: { checksRuntimePath: "/a" } },
    ]);
  } finally { cleanup(); await harness.dispose(); }
});

it("disables a runner field while its Reload is in flight and shows the stored value after it", async () => {
  const { harness, rpc } = await setup();
  try {
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, settings: {} });
    const { section, path } = await openRunner(settings);
    fireEvent.change(path, { target: { value: "/usr/bin" } });
    await harness.callRpc("globalSettings.set", { values: { checksRuntimePath: "/opt/other" } });
    fireEvent.blur(path);
    const conflict = await within(section).findByTestId("runner-conflict");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const read = rpc["globalSettings.get"]!;
    rpc["globalSettings.get"] = async (input: unknown) => { await held; return read(input); };
    fireEvent.click(within(conflict).getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(path.matches(":disabled")).toBe(true));
    expect(path.value).toBe("/usr/bin");
    release();
    await waitFor(() => expect(path.matches(":disabled")).toBe(false));
    expect(path.value).toBe("/opt/other");
    expect(within(section).queryByTestId("runner-conflict")).toBeNull();
  } finally { cleanup(); await harness.dispose(); }
});

it("keeps a runner path whose save failed; Retry writes the field's current draft over the original value and hides while it is invalid", async () => {
  const { bb, harness, rpc } = await setup();
  try {
    let fail = true;
    const write = rpc["globalSettings.set"]!;
    rpc["globalSettings.set"] = async (input: unknown) => { if (fail) throw new Error("Settings are read-only"); return write(input); };
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, settings: {} });
    const { section, cli } = await openRunner(settings);
    const status = () => within(section).queryByTestId("save-status");
    fireEvent.change(cli, { target: { value: "/opt/bin/bb" } });
    fireEvent.blur(cli);
    await waitFor(() => expect(status()?.textContent).toMatch(/^Failed: Settings are read-only/));
    expect(cli.value).toBe("/opt/bin/bb");
    // An invalid draft hides the Retry that would write the old path.
    fireEvent.change(cli, { target: { value: "bin/bb" } });
    expect(status()).toBeNull();
    // A new valid draft that fails offers Retry again; Retry sends the draft in the field at that time.
    fireEvent.change(cli, { target: { value: "/opt/bin/bb2" } });
    fireEvent.blur(cli);
    await waitFor(() => expect(within(status()!).getByRole("button", { name: "Retry" })).toBeTruthy());
    fireEvent.change(cli, { target: { value: "/opt/bin/bb3" } });
    fail = false;
    fireEvent.click(within(status()!).getByRole("button", { name: "Retry" }));
    await waitFor(async () => expect((await getChecksEnvironment(bb)).bbCli).toBe("/opt/bin/bb3"));
    expect(runnerWrites(settings).at(-1)).toEqual({ values: { checksBbCli: "/opt/bin/bb3" }, expected: { checksBbCli: "" } });
    await waitFor(() => expect(status()?.textContent).toBe("Saved"));
  } finally { cleanup(); await harness.dispose(); }
});

it("keeps one runner field's failure and Retry while the other field saves", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { bb, harness, rpc } = await setup();
  try {
    let fail = true;
    const write = rpc["globalSettings.set"]!;
    rpc["globalSettings.set"] = async (input: unknown) => {
      if (fail && "checksBbCli" in (input as { values: object }).values) throw new Error("Settings are read-only");
      return write(input);
    };
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, settings: {} });
    const { section, cli, path } = await openRunner(settings);
    const status = () => within(section).getByTestId("save-status");
    fireEvent.change(cli, { target: { value: "/opt/bin/bb" } });
    fireEvent.blur(cli);
    await wait(() => expect(status().textContent).toMatch(/^Failed: Settings are read-only/));
    fireEvent.change(path, { target: { value: "/usr/bin" } });
    fireEvent.blur(path);
    await wait(async () => expect((await getChecksEnvironment(bb)).runtimePath).toBe("/usr/bin"));
    await tick(50);
    expect(status().textContent).toMatch(/^Failed: Settings are read-only/);
    fail = false;
    fireEvent.click(within(status()).getByRole("button", { name: "Retry" }));
    await wait(() => expect(status().textContent).toBe("Saved"));
    expect((await getChecksEnvironment(bb)).bbCli).toBe("/opt/bin/bb");
  } finally { cleanup(); await harness.dispose(); }
});

it("clears a runner field's failure when it is reverted to the stored value or refused as a conflict", async () => {
  const { harness, rpc } = await setup();
  try {
    let fail = true;
    const write = rpc["globalSettings.set"]!;
    rpc["globalSettings.set"] = async (input: unknown) => { if (fail) throw new Error("Settings are read-only"); return write(input); };
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, settings: {} });
    const { section, path } = await openRunner(settings);
    const status = () => within(section).queryByTestId("save-status");
    fireEvent.change(path, { target: { value: "/usr/bin" } });
    fireEvent.blur(path);
    await waitFor(() => expect(status()?.textContent).toMatch(/^Failed: Settings are read-only/));
    // Back at the stored value: nothing is left to retry.
    fireEvent.change(path, { target: { value: "" } });
    fireEvent.blur(path);
    await waitFor(() => expect(status()).toBeNull());
    fireEvent.change(path, { target: { value: "/usr/bin" } });
    fireEvent.blur(path);
    await waitFor(() => expect(status()?.textContent).toMatch(/^Failed: Settings are read-only/));
    // Another window writes meanwhile: the Retry is refused as a conflict, which replaces the failure.
    await harness.callRpc("globalSettings.set", { values: { checksRuntimePath: "/opt/other" } });
    fail = false;
    fireEvent.click(within(status()!).getByRole("button", { name: "Retry" }));
    const conflict = await within(section).findByTestId("runner-conflict");
    expect(status()).toBeNull();
    fireEvent.click(within(conflict).getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(path.value).toBe("/opt/other"));
    expect(status()).toBeNull();
  } finally { cleanup(); await harness.dispose(); }
});

it("reloads only the conflicting runner field: the other field keeps its draft and its saved value", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { bb, harness, rpc } = await setup();
  try {
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, settings: {} });
    const { section, cli, path } = await openRunner(settings);
    // The bb path is saved here, then typed again without leaving the field.
    fireEvent.change(cli, { target: { value: "/opt/bin/bb" } });
    fireEvent.blur(cli);
    await wait(async () => expect((await getChecksEnvironment(bb)).bbCli).toBe("/opt/bin/bb"));
    fireEvent.change(cli, { target: { value: "/opt/bin/bb2" } });
    // Another window changes both fields; only the script PATH conflicts here.
    fireEvent.change(path, { target: { value: "/usr/bin" } });
    await harness.callRpc("globalSettings.set", { values: { checksRuntimePath: "/opt/other", checksBbCli: "/srv/bb" } });
    fireEvent.blur(path);
    const conflict = await wait(() => within(section).getByTestId("runner-conflict"));
    fireEvent.click(within(conflict).getByRole("button", { name: "Reload" }));
    await wait(() => expect(path.value).toBe("/opt/other"));
    expect(cli.value).toBe("/opt/bin/bb2");
    // Leaving the bb path field without its draft shows the value this page saved, not the one reloaded for the other key.
    fireEvent.change(cli, { target: { value: "/opt/bin/bb" } });
    fireEvent.blur(cli);
    await tick(100);
    expect(cli.value).toBe("/opt/bin/bb");
    expect(runnerWrites(settings).filter((write) => "checksBbCli" in (write as { values: object }).values)).toHaveLength(1);
  } finally { cleanup(); await harness.dispose(); }
});

/** A `checks.configPatch` whose calls wait for the test: `calls` lists them, and each settles on `release` or `refuse`. */
const gatedPatch = (rpc: Record<string, (input: unknown) => unknown>) => {
  const calls: { input: { patch: Record<string, unknown> }; release: () => void; refuse: (message: string) => void }[] = [];
  const real = rpc["checks.configPatch"]!;
  return {
    calls,
    rpc: {
      ...rpc,
      "checks.configPatch": (input: unknown) => new Promise((resolve, reject) => {
        calls.push({
          input: input as { patch: Record<string, unknown> },
          release: () => resolve(real(input)),
          refuse: (message) => reject(new Error(message)),
        });
      }),
    } as Record<string, (input: unknown) => unknown>,
  };
};
const field = (section: HTMLElement, label: string) => within(section).getByLabelText(label) as HTMLInputElement;
const armed = () => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

it("saves 800 ms after typing stops, and on blur even when focus moves to another field", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { bb, harness, project, rpc } = await setup();
  try {
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    const section = await wait(() => settings.getByRole("region", { name: "Repository checks" }));
    await wait(() => within(section).getByLabelText("Branch"));
    fireEvent.change(field(section, "Branch"), { target: { value: "main" } });
    await tick(300);
    expect(settings.rpcCalls.some((call) => call.method === "checks.configPatch")).toBe(false);
    await tick(500);
    await wait(() => expect(checksService(bb).status(project.id).config.branch).toBe("main"), 3_000);
    // Focus moving to the next field saves the first one at once.
    field(section, "Script").focus();
    fireEvent.change(field(section, "Script"), { target: { value: "checks/run.py" } });
    field(section, "Branch").focus();
    await wait(() => expect(checksService(bb).status(project.id).config.script).toBe("checks/run.py"));
    expect(settings.rpcCalls.filter((call) => call.method === "checks.configPatch")).toHaveLength(2);
  } finally { cleanup(); await harness.dispose(); }
});

it("sends one follow-up with the latest drafts when fields change during a write, and never writes an older value over a newer draft", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { harness, rpc: base } = await setup();
  const { calls, rpc } = gatedPatch(base);
  try {
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    const section = await wait(() => settings.getByRole("region", { name: "Repository checks" }));
    await wait(() => within(section).getByLabelText("Branch"));
    fireEvent.change(field(section, "Branch"), { target: { value: "main" } });
    fireEvent.blur(field(section, "Branch"));
    await wait(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.input.patch).toEqual({ branch: "main" });
    // Edits and blurs while the first write is in flight make exactly one follow-up.
    for (const text of ["checks/a.py", "checks/b.py", "checks/c.py"]) {
      fireEvent.change(field(section, "Script"), { target: { value: text } });
      fireEvent.blur(field(section, "Script"));
    }
    await tick(50);
    expect(calls).toHaveLength(1);
    calls[0]!.release();
    await wait(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.input.patch).toEqual({ script: "checks/c.py" });
    // A draft typed while the second write is in flight survives it and goes out next.
    fireEvent.change(field(section, "Script"), { target: { value: "checks/d.py" } });
    calls[1]!.release();
    await wait(() => expect(within(section).getByTestId("save-status").textContent).toBe("Saved"));
    expect(field(section, "Script").value).toBe("checks/d.py");
    fireEvent.blur(field(section, "Script"));
    await wait(() => expect(calls).toHaveLength(3));
    expect(calls[2]!.input.patch).toEqual({ script: "checks/d.py" });
    calls[2]!.release();
    await wait(() => expect(armed()).toBe(false));
    expect(field(section, "Script").value).toBe("checks/d.py");
  } finally { cleanup(); await harness.dispose(); }
});

it("keeps every draft when a write is refused, shows Failed with Retry and Discard, and recovers on Retry", async () => {
  const { bb, harness, project, rpc: base } = await setup();
  const { calls, rpc } = gatedPatch(base);
  try {
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    const section = await settings.findByRole("region", { name: "Repository checks" });
    await within(section).findByLabelText("Branch");
    fireEvent.change(field(section, "Branch"), { target: { value: "main" } });
    fireEvent.change(field(section, "Script"), { target: { value: "checks/run.py" } });
    fireEvent.blur(field(section, "Script"));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.input.patch).toEqual({ branch: "main", script: "checks/run.py" });
    calls[0]!.refuse("the fields disagree");
    expect((await within(section).findByTestId("save-status")).textContent).toMatch(/^Failed: the fields disagree/);
    expect(field(section, "Branch").value).toBe("main");
    expect(field(section, "Script").value).toBe("checks/run.py");
    expect(armed()).toBe(true);
    // The latest drafts go out on Retry, not the ones that failed.
    fireEvent.change(field(section, "Script"), { target: { value: "checks/other.py" } });
    fireEvent.click(within(section).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.input.patch).toEqual({ branch: "main", script: "checks/other.py" });
    calls[1]!.release();
    await waitFor(() => expect(within(section).getByTestId("save-status").textContent).toBe("Saved"));
    expect(checksService(bb).status(project.id).config).toMatchObject({ branch: "main", script: "checks/other.py" });
    expect(within(section).queryByRole("button", { name: "Discard changes" })).toBeNull();
    // Discard drops the drafts of a failed write.
    fireEvent.change(field(section, "Branch"), { target: { value: "dev" } });
    fireEvent.blur(field(section, "Branch"));
    await waitFor(() => expect(calls).toHaveLength(3));
    calls[2]!.refuse("no");
    fireEvent.click(await within(section).findByRole("button", { name: "Discard changes" }));
    expect(field(section, "Branch").value).toBe("main");
    expect(within(section).queryByTestId("save-status")?.textContent ?? "Saved").toBe("Saved");
    expect(armed()).toBe(false);
  } finally { cleanup(); await harness.dispose(); }
});

it("sends pending drafts when the view is left, finishes a follow-up with no view mounted, and shows an unsent or failed draft again on return", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { bb, harness, project, rpc: base } = await setup();
  const { calls, rpc } = gatedPatch(base);
  try {
    let settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    let section = await wait(() => settings.getByRole("region", { name: "Repository checks" }));
    await wait(() => within(section).getByLabelText("Branch"));
    // Leaving with a typed, unsent field sends it.
    fireEvent.change(field(section, "Branch"), { target: { value: "main" } });
    expect(armed()).toBe(true);
    cleanup();
    await wait(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.input.patch).toEqual({ branch: "main" });
    calls[0]!.release();
    await wait(() => expect(checksService(bb).status(project.id).config.branch).toBe("main"));
    await wait(() => expect(armed()).toBe(false));
    // Leaving while a write is in flight, after a later edit: the follow-up still goes out when the first settles.
    settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    section = await wait(() => settings.getByRole("region", { name: "Repository checks" }));
    await wait(() => within(section).getByLabelText("Branch"));
    fireEvent.change(field(section, "Script"), { target: { value: "checks/run.py" } });
    fireEvent.blur(field(section, "Script"));
    await wait(() => expect(calls).toHaveLength(2));
    fireEvent.change(field(section, "Script"), { target: { value: "checks/next.py" } });
    cleanup();
    await tick(50);
    expect(calls).toHaveLength(2);
    calls[1]!.release();
    await wait(() => expect(calls).toHaveLength(3));
    expect(calls[2]!.input.patch).toEqual({ script: "checks/next.py" });
    calls[2]!.refuse("the fields disagree");
    await tick(50);
    // Back on the page: the refused draft, its error and Retry are there, and Retry recovers.
    settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    section = await wait(() => settings.getByRole("region", { name: "Repository checks" }));
    await wait(() => within(section).getByLabelText("Branch"));
    expect(field(section, "Script").value).toBe("checks/next.py");
    expect((await wait(() => within(section).getByTestId("save-status"))).textContent).toMatch(/^Failed: the fields disagree/);
    fireEvent.click(within(section).getByRole("button", { name: "Retry" }));
    await wait(() => expect(calls).toHaveLength(4));
    calls[3]!.release();
    await wait(() => expect(within(section).getByTestId("save-status").textContent).toBe("Saved"));
    expect(checksService(bb).status(project.id).config.script).toBe("checks/next.py");
    // An invalid draft is shown again with its error.
    fireEvent.change(field(section, "Interval (minutes)"), { target: { value: "x" } });
    cleanup();
    settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    section = await wait(() => settings.getByRole("region", { name: "Repository checks" }));
    await wait(() => within(section).getByLabelText("Branch"));
    expect(field(section, "Interval (minutes)").value).toBe("x");
    expect(within(section).getByRole("alert").textContent).toMatch(/1 to 1440/);
    expect(armed()).toBe(true);
    expect(calls).toHaveLength(4);
  } finally { cleanup(); await harness.dispose(); }
});

it("keeps Failed, Retry and Discard when a later flush writes nothing because the only draft is invalid", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { harness, rpc: base } = await setup();
  const { calls, rpc } = gatedPatch(base);
  try {
    let settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    let section = await wait(() => settings.getByRole("region", { name: "Repository checks" }));
    await wait(() => within(section).getByLabelText("Branch"));
    fireEvent.change(field(section, "Interval (minutes)"), { target: { value: "15" } });
    fireEvent.blur(field(section, "Interval (minutes)"));
    await wait(() => expect(calls).toHaveLength(1));
    calls[0]!.refuse("the fields disagree");
    await wait(() => expect(within(section).getByTestId("save-status").textContent).toMatch(/^Failed: the fields disagree/));
    // The draft becomes invalid: leaving the field sends nothing, and the failure stays with its buttons.
    fireEvent.change(field(section, "Interval (minutes)"), { target: { value: "x" } });
    fireEvent.blur(field(section, "Interval (minutes)"));
    await tick(50);
    expect(calls).toHaveLength(1);
    expect(within(section).getByTestId("save-status").textContent).toMatch(/^Failed: the fields disagree/);
    expect(within(section).getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(within(section).getByRole("button", { name: "Discard changes" })).toBeTruthy();
    // Unmounting sends nothing either, and the failure is still there on return.
    cleanup();
    await tick(50);
    expect(calls).toHaveLength(1);
    settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    section = await wait(() => settings.getByRole("region", { name: "Repository checks" }));
    await wait(() => within(section).getByLabelText("Branch"));
    expect(within(section).getByTestId("save-status").textContent).toMatch(/^Failed: the fields disagree/);
    expect(within(section).getByRole("button", { name: "Discard changes" })).toBeTruthy();
    // Putting the field back to its stored value leaves nothing to retry: the failure goes with the last flush.
    fireEvent.change(field(section, "Interval (minutes)"), { target: { value: "10" } });
    fireEvent.blur(field(section, "Interval (minutes)"));
    await wait(() => expect(within(section).queryByRole("button", { name: "Discard changes" })).toBeNull());
    expect(calls).toHaveLength(1);
  } finally { cleanup(); await harness.dispose(); }
});

it("sends a revert to the old stored value made while a write of another value is in flight", async () => {
  const { bb, harness, project, rpc: base } = await setup();
  const { calls, rpc } = gatedPatch(base);
  try {
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    const section = await settings.findByRole("region", { name: "Repository checks" });
    await within(section).findByLabelText("Branch");
    expect(field(section, "Interval (minutes)").value).toBe("10");
    fireEvent.change(field(section, "Interval (minutes)"), { target: { value: "15" } });
    fireEvent.blur(field(section, "Interval (minutes)"));
    await waitFor(() => expect(calls).toHaveLength(1));
    // Back to the value the server held before: against the write in flight it is a change.
    fireEvent.change(field(section, "Interval (minutes)"), { target: { value: "10" } });
    fireEvent.blur(field(section, "Interval (minutes)"));
    expect(armed()).toBe(true);
    calls[0]!.release();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.input.patch).toEqual({ intervalMinutes: 10 });
    calls[1]!.release();
    await waitFor(() => expect(within(section).getByTestId("save-status").textContent).toBe("Saved"));
    await waitFor(() => expect(checksService(bb).status(project.id).config.intervalMinutes).toBe(10));
    expect(field(section, "Interval (minutes)").value).toBe("10");
    expect(armed()).toBe(false);
  } finally { cleanup(); await harness.dispose(); }
});

it("sends a revert made while a write is in flight even when the view is gone before the write settles, and shows it saved on return", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { bb, harness, project, rpc: base } = await setup();
  const { calls, rpc } = gatedPatch(base);
  try {
    let settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    let section = await wait(() => settings.getByRole("region", { name: "Repository checks" }));
    await wait(() => within(section).getByLabelText("Branch"));
    fireEvent.change(field(section, "Interval (minutes)"), { target: { value: "15" } });
    fireEvent.blur(field(section, "Interval (minutes)"));
    await wait(() => expect(calls).toHaveLength(1));
    fireEvent.change(field(section, "Interval (minutes)"), { target: { value: "10" } });
    // The settings tree is unmounted before the first response; nothing renders after this.
    cleanup();
    await tick(50);
    expect(calls).toHaveLength(1);
    calls[0]!.release();
    await wait(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.input.patch).toEqual({ intervalMinutes: 10 });
    calls[1]!.release();
    await wait(() => expect(checksService(bb).status(project.id).config.intervalMinutes).toBe(10));
    await wait(() => expect(armed()).toBe(false));
    settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    section = await wait(() => settings.getByRole("region", { name: "Repository checks" }));
    await wait(() => within(section).getByLabelText("Branch"));
    expect(field(section, "Interval (minutes)").value).toBe("10");
    expect(within(section).queryByTestId("save-status")).toBeNull();
    expect(calls).toHaveLength(2);
  } finally { cleanup(); await harness.dispose(); }
});
