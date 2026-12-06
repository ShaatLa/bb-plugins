// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
const app = await loadPluginApp(() => import("./app"));
afterEach(cleanup);
HTMLElement.prototype.scrollIntoView = vi.fn();
const settingsSlot = (rpc: Record<string, (input: any) => unknown>, sdk = {}) =>
  renderSlot(app.settingsSections[0], {}, {
    rpc: { "config.get": () => ({}), "profiles.settings.read": () => ({ profiles: [] }), ...rpc },
    sdk: { threads: { list: async () => [] }, providers: { list: async () => [] }, ...sdk },
  });

it("renders one project form and saves only the selected project", async () => {
  const defaults = { enabled: false, method: "instruction", instruction: "Review the task.", instructionFile: "", script: "spawn.py", remote: "", branch: "", machine: "", ttlMinutes: 10 };
  const projects = [
    { id: "proj_sample", name: "Sample", values: { ...defaults, method: "script", script: "tools/spawn.py" } },
    { id: "proj_other", name: "Other", values: { ...defaults } },
    { id: "proj_third", name: "Third", values: { ...defaults } },
  ];
  const write = vi.fn(async ({ projectId, values }) => { const project = projects.find(p => p.id === projectId)!; project.values = { ...project.values, ...values }; return project.values; });
  const slot = settingsSlot({ "settings.read": () => ({ projects }), "settings.write": write });
  const projectSelect = await slot.findByRole("combobox", { name: "Project" });
  expect(projectSelect.closest("section")?.getAttribute("data-settings-anchor")).toBe("Project");
  expect(slot.getByRole("switch").closest("section")?.getAttribute("data-settings-anchor")).toBe("Session launches");
  async function choose(name: string) {
    fireEvent.keyDown(slot.getByRole("combobox", { name: "Project" }), { key: "Enter" });
    const option = await slot.findByRole("option", { name });
    await act(async () => { fireEvent.keyDown(option, { key: "Enter" }); });
  }
  expect(slot.getAllByRole("switch")).toHaveLength(1);
  expect(slot.queryByRole("button", { name: "Save" })).toBeNull();
  expect(write).not.toHaveBeenCalled();
  expect(slot.getByLabelText("Launch script")).toBeTruthy();
  const repository = slot.getByLabelText("Builder repository");
  await act(async () => { fireEvent.change(repository, { target: { value: "../builder" } }); });
  expect(write).not.toHaveBeenCalled();
  await act(async () => { fireEvent.change(repository, { target: { value: "git@git.example.test:owner/builders.git" } }); });
  expect(write).toHaveBeenLastCalledWith({
    projectId: "proj_sample", values: expect.objectContaining({ remote: "git@git.example.test:owner/builders.git" }),
  });
  await choose("Other");
  expect(slot.queryByLabelText("Launch script")).toBeNull();
  expect(slot.getByLabelText("Launch method")).toBeTruthy();
  expect(slot.getAllByRole("switch")).toHaveLength(1);
  await act(async () => { fireEvent.click(slot.getByRole("switch")); });
  expect(write).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenCalledWith(expect.objectContaining({ projectId: "proj_other", values: expect.objectContaining({ enabled: true }) }));
  await choose("Third");
  expect(slot.getByRole("switch").getAttribute("aria-checked")).toBe("false");
  await choose("Other");
  expect(slot.getByRole("switch").getAttribute("aria-checked")).toBe("true");
  expect(projects[0].values.enabled).toBe(false);
});

it("serializes autosaves without replacing controls, losing focus or overwriting newer edits", async () => {
  const values = { enabled: false, method: "script", instruction: "", script: "spawn.py", remote: "", branch: "", machine: "", ttlMinutes: 10 };
  let finish!: (value: typeof values) => void;
  const write = vi.fn(async ({ values }) => values);
  write.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const read = vi.fn(() => ({ projects: [{ id: "proj_sample", name: "Sample", values }] }));
  const slot = settingsSlot({ "settings.read": read, "settings.write": write });
  const input = await slot.findByLabelText("Launch script") as HTMLInputElement;
  input.focus();
  await act(async () => { fireEvent.change(input, { target: { value: "first.py" } }); });
  await act(async () => { fireEvent.change(input, { target: { value: "second.py" } }); });
  input.setSelectionRange(3, 3);
  expect(write).toHaveBeenCalledTimes(1);
  expect(input.disabled).toBe(false);
  await act(async () => { finish({ ...values, script: "first.py" }); });
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls.map(([request]) => request.values.script)).toEqual(["first.py", "second.py"]);
  expect(slot.getByLabelText("Launch script")).toBe(input);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("second.py");
  expect(input.selectionStart).toBe(3);
  expect(read).toHaveBeenCalledTimes(1);
});

it("keeps invalid drafts editable and reports failed autosaves without blocking a retry", async () => {
  const values = { enabled: false, method: "script", instruction: "", script: "spawn.py", remote: "", branch: "", machine: "", ttlMinutes: 10 };
  const write = vi.fn(async ({ values }) => values).mockRejectedValueOnce(new Error("Offline"));
  const slot = settingsSlot({ "settings.read": () => ({ projects: [{ id: "proj_sample", name: "Sample", values }] }), "settings.write": write });
  const input = await slot.findByLabelText("Admission lifetime, minutes") as HTMLInputElement;
  await act(async () => { fireEvent.change(input, { target: { value: "" } }); });
  expect(input.value).toBe("");
  expect(write).not.toHaveBeenCalled();
  expect(slot.getByRole("status").textContent).toContain("Enter valid values");
  await act(async () => { fireEvent.change(input, { target: { value: "20" } }); });
  expect(slot.getByRole("alert").textContent).toContain("Offline");
  await act(async () => { fireEvent.change(input, { target: { value: "21" } }); });
  expect(write).toHaveBeenCalledTimes(2);
  expect(slot.getByRole("alert").textContent).toBe("");
  expect(slot.getByLabelText("Admission lifetime, minutes")).toBe(input);
});

it("uses the sidebar's project and UTC period for activity and edits that same project's settings", async () => {
  const defaults = { enabled: false, method: "instruction", instruction: "Review the task.", script: "spawn.py", remote: "", branch: "", machine: "", ttlMinutes: 10 };
  const projects = [
    { id: "proj_sample", name: "Sample", values: { ...defaults, method: "script" } },
    { id: "proj_other", name: "Other", values: { ...defaults } },
  ];
  let sampleStarts = 4;
  const report = vi.fn(({ projectId, from, to }) => ({
    from, to, coverageStartedAt: "2025-01-01T12:00:00.000Z",
    projects: [{
      projectId, name: projectId === "proj_sample" ? "Sample" : "Other", starts: projectId === "proj_sample" ? sampleStarts : 6, dryRuns: 2, blockedStarts: 1,
      refusals: projectId === "proj_sample" ? [{ operation: "dispatch", reason: "missing_admission", count: 1 }] : [],
    }],
  }));
  const write = vi.fn(async ({ values }) => values);
  const panel = app.navPanels[0]!;
  expect(panel.title).toBe("Spawn Gate");
  const slot = renderSlot(panel, { subPath: "" }, {
    rpc: { "settings.read": () => ({ projects }), report, "settings.write": write },
  });
  expect(await slot.findByRole("cell", { name: "missing_admission" })).toBeTruthy();
  const initial = report.mock.calls[0]![0];
  expect(initial.projectId).toBe("proj_sample");
  expect(Date.parse(initial.to) - Date.parse(initial.from)).toBe(6 * 86_400_000);
  expect(slot.queryByRole("button", { name: "Refresh" })).toBeNull();
  sampleStarts = 5;
  await act(async () => { await slot.behavior.experimental_invalidateRpc(["report:proj_other", "report"]); });
  expect(report).toHaveBeenCalledTimes(1);
  await act(async () => { await slot.behavior.experimental_invalidateRpc(["report:proj_sample", "report"]); });
  expect(await slot.findByText("5")).toBeTruthy();

  async function choose(label: string, optionName: string) {
    fireEvent.keyDown(slot.getByRole("combobox", { name: label }), { key: "Enter" });
    const option = await slot.findByRole("option", { name: optionName });
    await act(async () => { fireEvent.keyDown(option, { key: "Enter" }); });
  }
  await choose("Period", "Today");
  expect(report.mock.calls.at(-1)?.[0]).toEqual({ projectId: "proj_sample", from: initial.to, to: initial.to });
  await choose("Project", "Other");
  expect(report.mock.calls.at(-1)?.[0]).toEqual({ projectId: "proj_other", from: initial.to, to: initial.to });
  await slot.findByText("6");
  expect(slot.queryByRole("table", { name: "Refusals by reason" })).toBeNull();
  expect(slot.queryByText("No refusals recorded in this period.")).toBeNull();
  expect(slot.getByRole("switch").closest("section")?.getAttribute("data-settings-anchor")).toBe("Project");
  expect(slot.getByRole("combobox", { name: "Period" }).closest("section")?.getAttribute("data-settings-anchor")).toBe("Activity");
  write.mockRejectedValueOnce(new Error("Offline"));
  await act(async () => { fireEvent.click(slot.getByRole("switch")); });
  expect(slot.getByRole("switch").getAttribute("aria-checked")).toBe("false");
  expect(slot.getByRole("alert").textContent).toContain("Offline");
  await act(async () => { fireEvent.click(slot.getByRole("switch")); });
  expect(slot.getByRole("switch").getAttribute("aria-checked")).toBe("true");
  expect(write).toHaveBeenCalledWith({ projectId: "proj_other", values: { enabled: true } });
  fireEvent.click(slot.getByText("Project settings"));
  await act(async () => { fireEvent.change(slot.getByLabelText("Launch instructions"), { target: { value: "Follow the launch checklist." } }); });
  expect(write.mock.calls.at(-1)?.[0].values).not.toHaveProperty("enabled");
});

it("shows the single project without an active selector and links to plugin settings", async () => {
  const projects = [{ id: "proj_sample", name: "Sample", values: {
    enabled: false, method: "script", instruction: "", script: "spawn.py", remote: "", branch: "", machine: "", ttlMinutes: 10,
  } }];
  const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
    rpc: {
      "settings.read": () => ({ projects }),
      report: () => ({
        from: "2025-01-01", to: "2025-01-01", coverageStartedAt: "2025-01-01T00:00:00.000Z",
        projects: [{ projectId: "proj_sample", name: "Sample", starts: 0, dryRuns: 0, blockedStarts: 0, refusals: [] }],
      }),
    },
  });
  const selector = await slot.findByRole("combobox", { name: "Project" });
  expect((selector as HTMLButtonElement).disabled).toBe(true);
  expect(selector.textContent).toBe("Sample");
  expect(slot.getByRole("link", { name: "Plugin settings" }).getAttribute("href")).toBe("/settings/plugins/spawn-gate");
});

it("leaves separately managed settings out of autosaves", async () => {
  const projects = [{ id: "proj_sample", name: "Sample", values: {
    enabled: false, method: "card", instruction: "", instructionFile: "", templateFile: ".bb/brief.md", script: "spawn.py", remote: "", branch: "", machine: "", ttlMinutes: 10, modelTiers: { example: "codex/model-example" }, planPartExperimentRole: "executor",
  } }];
  const write = vi.fn(async ({ values }) => ({ ...projects[0].values, ...values }));
  const slot = settingsSlot({ "settings.read": () => ({ projects }), "settings.write": write });
  const template = await slot.findByLabelText("Brief template file");
  await act(async () => { fireEvent.change(template, { target: { value: ".bb/new-brief.md" } }); });
  expect(write).toHaveBeenLastCalledWith({ projectId: "proj_sample", values: expect.objectContaining({ templateFile: ".bb/new-brief.md" }) });
  expect(write.mock.lastCall?.[0].values).not.toHaveProperty("modelTiers");
  expect(write.mock.lastCall?.[0].values).not.toHaveProperty("planPartExperimentRole");
});

it("shows the brief template field in Card mode and saves it", async () => {
  const projects = [{ id: "proj_sample", name: "Sample", values: {
    enabled: false, method: "card", instruction: "", instructionFile: "", templateFile: ".bb/brief.md", script: "spawn.py", remote: "", branch: "", machine: "", ttlMinutes: 10, modelTiers: {},
  } }];
  const write = vi.fn(async ({ values }) => ({ ...projects[0].values, ...values }));
  const slot = settingsSlot({ "settings.read": () => ({ projects }), "settings.write": write });
  const template = await slot.findByLabelText("Brief template file");
  expect(slot.queryByLabelText("Launch script")).toBeNull();
  expect(slot.queryByLabelText("Launch instructions")).toBeNull();
  await act(async () => { fireEvent.change(template, { target: { value: "process/brief.md" } }); });
  expect(write).toHaveBeenLastCalledWith({ projectId: "proj_sample", values: expect.objectContaining({ templateFile: "process/brief.md" }) });
});

it("autosaves a complete profile once, separate from the manager and explicit removal", async () => {
  const values = { enabled: false, method: "instruction", instruction: "", ttlMinutes: 10 };
  const write = vi.fn(async (_input: unknown) => ({ status: "saved" }));
  const manager = vi.fn(async (_input: unknown) => ({}));
  const models = vi.fn(async () => ({
    models: [{ id: "model-example", displayName: "Example model", reasoningDiscovery: "known",
      supportedReasoningEfforts: [{ reasoningEffort: "medium", label: "Medium" }] }],
  }));
  const slot = settingsSlot({
    "settings.read": () => ({ projects: [{ id: "proj_sample", name: "Sample", values }] }),
    "profiles.settings.write": write,
    "config.set": manager,
  }, {
    threads: { list: async () => [{ id: "thr_example", title: "Example manager" }] },
    providers: { list: async () => [{ id: "example", displayName: "Example provider", available: true }], models },
  });
  async function choose(label: string, name: string) {
    const trigger = await slot.findByRole("combobox", { name: label });
    await waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(false));
    fireEvent.keyDown(trigger, { key: "Enter" });
    const option = await slot.findByRole("option", { name });
    await act(async () => { fireEvent.keyDown(option, { key: "Enter" }); });
  }
  await choose("Project catalog manager", "Example manager");
  expect(manager).toHaveBeenCalledExactlyOnceWith({ projectId: "proj_sample", key: "catalogManagerThreadId", value: "thr_example" });
  await choose("Catalog scope", "Project override");
  await choose("Profile key", "Add profile…");
  fireEvent.change(slot.getByLabelText("New profile key"), { target: { value: "standard" } });
  fireEvent.change(slot.getByLabelText("Profile label"), { target: { value: "Draft" } });
  await choose("Primary provider", "Example provider");
  await choose("Primary model", "Example model");
  expect(models).toHaveBeenCalledWith(expect.objectContaining({ providerId: "example", projectId: "proj_sample" }));
  expect(write).not.toHaveBeenCalled();
  await choose("Primary effort", "Medium");
  const label = slot.getByLabelText("Profile label");
  fireEvent.change(label, { target: { value: "St" } });
  fireEvent.change(label, { target: { value: "Standard" } });
  fireEvent.click(slot.getByRole("switch", { name: "Heavy profile" }));
  expect(write).not.toHaveBeenCalled();

  await slot.findByText("Profile saved.", {}, { timeout: 2000 });
  expect(write).toHaveBeenCalledExactlyOnceWith({ projectId: "proj_sample", key: "standard", value: {
    label: "Standard", heavy: true, primary: { providerId: "example", modelId: "model-example", effort: "medium" }, equivalents: [],
  } });
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Remove entry" })); });
  expect(write).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenLastCalledWith({ projectId: "proj_sample", key: "standard", value: null });
});
