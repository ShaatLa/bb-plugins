// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
const app = await loadPluginApp(() => import("./app"));
afterEach(cleanup);
HTMLElement.prototype.scrollIntoView = vi.fn();
const settingsSlot = (rpc: Record<string, (input: any) => unknown>, sdk = {}) =>
  renderSlot(app.settingsSections[0], {}, {
    rpc: { "profiles.settings.read": () => ({ profiles: [] }),
      "strength.settings.read": () => ({ revision: "example", rows: [] }), ...rpc },
    sdk: { providers: { list: async () => [] }, ...sdk },
  });

const noOptions = () => ({ cards: [], roles: [], bundledBuilder: false });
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
    rpc: { "settings.read": () => ({ projects }), report, "settings.write": write, "preview.options": noOptions },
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
  expect(slot.getByRole("switch", { name: "Enable spawn gate for this project" }).closest("section")?.getAttribute("data-settings-anchor")).toBe("Project");
  expect(slot.getByRole("combobox", { name: "Period" }).closest("section")?.getAttribute("data-settings-anchor")).toBe("Activity");
  write.mockRejectedValueOnce(new Error("Offline"));
  await act(async () => { fireEvent.click(slot.getByRole("switch", { name: "Enable spawn gate for this project" })); });
  expect(slot.getByRole("switch", { name: "Enable spawn gate for this project" }).getAttribute("aria-checked")).toBe("false");
  expect(slot.getByRole("alert").textContent).toContain("Offline");
  await act(async () => { fireEvent.click(slot.getByRole("switch", { name: "Enable spawn gate for this project" })); });
  expect(slot.getByRole("switch", { name: "Enable spawn gate for this project" }).getAttribute("aria-checked")).toBe("true");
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
      "preview.options": noOptions,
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
    enabled: false, method: "card", instruction: "", instructionFile: "", templateFile: ".bb/brief.md", script: "spawn.py", remote: "", branch: "", machine: "", ttlMinutes: 10, modelTiers: { example: "codex/model-example" },
  } }];
  const write = vi.fn(async ({ values }) => ({ ...projects[0].values, ...values }));
  const slot = settingsSlot({ "settings.read": () => ({ projects }), "settings.write": write });
  const template = await slot.findByLabelText("Brief template file");
  await act(async () => { fireEvent.change(template, { target: { value: ".bb/new-brief.md" } }); });
  expect(write).toHaveBeenLastCalledWith({ projectId: "proj_sample", values: expect.objectContaining({ templateFile: ".bb/new-brief.md" }) });
  expect(write.mock.lastCall?.[0].values).not.toHaveProperty("modelTiers");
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

const previewSlot = (values: Record<string, unknown>, options: object, preview: (input: any) => unknown) => {
  const projects = [{ id: "proj_sample", name: "Sample", values: {
    enabled: true, method: "script", instruction: "", script: "spawn.py", remote: "", branch: "", machine: "", ttlMinutes: 10, ...values,
  } }];
  return renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: {
    "settings.read": () => ({ projects }),
    report: () => ({ from: "2025-01-01", to: "2025-01-01", coverageStartedAt: "2025-01-01T00:00:00.000Z",
      projects: [{ projectId: "proj_sample", name: "Sample", starts: 0, dryRuns: 0, blockedStarts: 0, refusals: [] }] }),
    "preview.options": () => options,
    preview,
  } });
};
const answer = {
  parent: "current lead of EXA-1, thr_lead",
  root: { note: "No rules source is on for this project, so nothing is added." },
  skills: { note: "No rules source is on for this project." },
  roleFile: { source: "The session reads this file itself · /process/roles/executor.md at 4f2a91c", text: "# Executor" },
  brief: { source: "Script spawn.py, main at 4f2a91c · card EXA-1", text: "b".repeat(1234) },
  gate: { source: "Spawn Gate · a session sees its own ID instead of <parent-thread-id>", text: "Spawn Gate requires an admission." },
  refusal: { message: "Work Board active-card limit: 6 of 6 slots in use.", reasonCode: "project_active_card_limit" },
};

it("shows each part with its source and size, and the refusal beside the brief", async () => {
  const preview = vi.fn(() => answer);
  const slot = previewSlot({}, { cards: [{ key: "EXA-1", title: "Example" }], roles: ["lead", "impl", "review"], bundledBuilder: true }, preview);
  const show = await slot.findByRole("button", { name: "Show brief" });
  await waitFor(() => expect((show as HTMLButtonElement).disabled).toBe(false));
  fireEvent.change(slot.getByLabelText("Card"), { target: { value: "EXA-1 · Example" } });
  expect(preview).not.toHaveBeenCalled();
  expect(slot.queryByLabelText("Script arguments")).toBeNull();
  await act(async () => { fireEvent.click(show); });
  expect(preview).toHaveBeenCalledWith({ projectId: "proj_sample", args: ["--card", "EXA-1", "--role", "impl"] });
  const brief = slot.getByRole("region", { name: "Brief" });
  expect(brief.textContent).toContain("1,234 characters");
  expect(brief.textContent).toContain(answer.brief.source);
  expect(brief.querySelector("pre")!.textContent).toBe(answer.brief.text);
  const role = slot.getByRole("region", { name: "Role file" });
  expect(role.textContent).toContain("The session reads this file itself");
  expect(role.textContent).toContain("10 characters");
  expect(slot.getByRole("region", { name: "Spawn Gate instructions" }).textContent).toContain(answer.gate.source);
  expect(slot.getByRole("region", { name: "Project root rules" }).textContent).toContain(answer.root.note);
  expect(slot.getByText(answer.refusal.message).closest("[role=alert]")!.textContent).toContain("A launch would be refused now");
  expect(slot.getByText("Parent: current lead of EXA-1, thr_lead")).toBeTruthy();
  fireEvent.change(slot.getByLabelText("Parent session"), { target: { value: "thr_other" } });
  expect(slot.queryByRole("region", { name: "Brief" })).toBeNull();
});

it("turns script arguments into argv line by line and ignores an answer that an edit overtook", async () => {
  let finish!: (value: typeof answer) => void;
  const preview = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  const slot = previewSlot({}, { cards: [], roles: ["executor"], bundledBuilder: false }, preview);
  const script = await slot.findByLabelText("Script arguments") as HTMLTextAreaElement;
  fireEvent.change(slot.getByLabelText("Card"), { target: { value: "EXA-1" } });
  fireEvent.change(script, { target: { value: "--card={card}\n--role\n{role}\n--note\ntwo words\n--empty\n\n--blank\n  \n" } });
  fireEvent.change(slot.getByLabelText("Parent session"), { target: { value: " thr_lead " } });
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Show brief" })); });
  expect(preview).toHaveBeenCalledWith({ projectId: "proj_sample", parentThreadId: "thr_lead",
    args: ["--card=EXA-1", "--role", "executor", "--note", "two words", "--empty", "", "--blank", "  "] });
  expect(slot.getByRole("button", { name: "Building…" })).toBeTruthy();
  fireEvent.change(slot.getByLabelText("Card"), { target: { value: "EXA-2" } });
  await act(async () => { finish(answer); });
  expect(slot.queryByRole("region", { name: "Brief" })).toBeNull();
});

it("adds the launch fields that a Card project needs", async () => {
  const preview = vi.fn(() => answer);
  const slot = previewSlot({ method: "card", modelTiers: { standard: "codex/example-model", ordered: ["codex/a", "codex/b"] } },
    { cards: [], roles: ["executor"], bundledBuilder: false }, preview);
  const show = await slot.findByRole("button", { name: "Show brief" });
  await waitFor(() => expect((show as HTMLButtonElement).disabled).toBe(false));
  expect(slot.queryByLabelText("Script arguments")).toBeNull();
  fireEvent.change(slot.getByLabelText("Card"), { target: { value: "EXA-1" } });
  fireEvent.change(slot.getByLabelText("Task"), { target: { value: "- Build the export." } });
  await act(async () => { fireEvent.click(show); });
  expect(preview).toHaveBeenCalledWith({ projectId: "proj_sample",
    args: ["--card", "EXA-1", "--role", "executor", "--tier", "standard", "--effort", "medium", "--task=- Build the export."] });
});

it("still previews typed values after the lists fail to load", async () => {
  const preview = vi.fn(() => answer);
  const failed = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: {
    "settings.read": () => ({ projects: [{ id: "proj_sample", name: "Sample", values: { enabled: true, method: "script", instruction: "", script: "spawn.py", remote: "", branch: "", machine: "", ttlMinutes: 10 } }] }),
    report: () => ({ from: "2025-01-01", to: "2025-01-01", coverageStartedAt: "2025-01-01T00:00:00.000Z", projects: [] }),
    "preview.options": () => { throw new Error("Offline"); },
    preview,
  } });
  expect((await failed.findByText("Could not list cards and roles: Offline")).getAttribute("role")).toBe("alert");
  fireEvent.change(failed.getByLabelText("Role"), { target: { value: "impl" } });
  const show = failed.getByRole("button", { name: "Show brief" }) as HTMLButtonElement;
  expect(show.disabled).toBe(false);
  await act(async () => { fireEvent.click(show); });
  expect(preview).toHaveBeenCalledOnce();
});

it("suggests open cards under a Card field that takes any key", async () => {
  const preview = vi.fn(() => answer);
  const slot = previewSlot({}, { cards: [{ key: "EXA-1", title: "Export" }, { key: "EXA-2", title: "Import" }], roles: ["impl"], bundledBuilder: true }, preview);
  const show = await slot.findByRole("button", { name: "Show brief" });
  await waitFor(() => expect((show as HTMLButtonElement).disabled).toBe(false));
  const card = slot.getByRole("combobox", { name: "Card" }) as HTMLInputElement;
  const options = () => slot.queryAllByRole("option").map(option => option.textContent);
  expect(options()).toEqual([]);
  act(() => card.focus());
  expect(options()).toEqual(["EXA-1 · Export", "EXA-2 · Import"]);
  fireEvent.keyDown(card, { key: "ArrowDown" });
  expect(document.activeElement!.textContent).toBe("EXA-1 · Export");
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(document.activeElement).toBe(card);
  expect(options()).toEqual([]);
  fireEvent.change(card, { target: { value: "imp" } });
  expect(options()).toEqual(["EXA-2 · Import"]);
  fireEvent.click(slot.getByRole("option", { name: "EXA-2 · Import" }));
  expect(card.value).toBe("EXA-2 · Import");
  expect(options()).toEqual([]);
  await act(async () => { fireEvent.click(show); });
  expect(preview).toHaveBeenLastCalledWith({ projectId: "proj_sample", args: ["--card", "EXA-2", "--role", "impl"] });
  fireEvent.change(card, { target: { value: "EXA-99" } });
  expect(options()).toEqual([]);
  await act(async () => { fireEvent.click(show); });
  expect(preview).toHaveBeenLastCalledWith({ projectId: "proj_sample", args: ["--card", "EXA-99", "--role", "impl"] });
});

const sourceValues = { sourceEnabled: false, sourceClonePath: "", sourceBranch: "", sourceRootFile: "", sourceSkillsDir: ".bb/skills", sourceAllowSync: false };
const launchValues = { enabled: false, method: "script", instruction: "Review the task.", instructionFile: "", script: "spawn.py", remote: "", branch: "", machine: "", ttlMinutes: 10 };
const sourceDetail = {
  enabled: true, allowSync: true, clonePath: "/example/process", branch: "main", rootFile: "ROOT.md", preview: "# Project process", sync: null,
  source: { ok: true, rootPath: "/example/process/ROOT.md", rootLength: 17, cap: 4096, branch: "main" },
  skills: { selectable: ["release-check"], skipped: [{ name: "draft-skill", reason: "not linked yet" }], moreSkipped: 0 },
};
function sourcePage(values: Record<string, unknown>, rpc: Record<string, (input: any) => unknown>, slot: "page" | "settings" = "page") {
  const all = { "settings.read": () => ({ projects: [{ id: "proj_sample", name: "Sample", values: { ...launchValues, ...sourceValues, ...values } }] }),
    report: () => ({ from: "2025-01-01", to: "2025-01-01", coverageStartedAt: "2025-01-01T00:00:00.000Z", projects: [] }),
    "preview.options": noOptions,
    "roles.list": () => ({ editable: false, reason: "role writes are off", catalogAvailable: true, bundledBuilder: false, room: 0, roles: [] }), ...rpc };
  return slot === "settings" ? settingsSlot(all) : renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: all });
}

it("has the source settings on the page and not in the plugin settings", async () => {
  const none = () => ({ supplier: "none", detail: null });
  const page = sourcePage({}, { "source.detail": none });
  expect(await page.findByRole("switch", { name: "Own rules source" })).toBeTruthy();
  expect(await page.findByText(/This project has no rules source/)).toBeTruthy();
  cleanup();
  const settings = sourcePage({}, { "source.detail": none }, "settings");
  await settings.findByLabelText("Launch script");
  expect(settings.queryByLabelText("Own rules source")).toBeNull();
  expect(settings.queryByLabelText("Folder")).toBeNull();
});

it("saves each source field alone, shows a refusal, and keeps them out of the launch form's save", async () => {
  const set = vi.fn(async ({ key, value }) => {
    if (key === "sourceEnabled") throw new Error("Not enabled: skills also in another enabled project: review (proj_other)");
    return { [key]: value };
  });
  const write = vi.fn(async ({ values }) => values);
  const detail = vi.fn(() => ({ supplier: "none", detail: null }));
  const page = sourcePage({}, { "source.detail": detail, "config.set": set, "settings.write": write });
  const folder = await page.findByLabelText("Folder") as HTMLInputElement;
  await act(async () => { fireEvent.change(folder, { target: { value: "relative" } }); });
  await act(async () => { fireEvent.blur(folder); });
  expect(set).not.toHaveBeenCalled();
  expect(page.getByText("Folder must be an absolute path")).toBeTruthy();
  expect(folder.value).toBe("relative");
  await act(async () => { fireEvent.change(folder, { target: { value: "/example/process" } }); });
  await act(async () => { fireEvent.keyDown(folder, { key: "Enter" }); });
  expect(set).toHaveBeenCalledExactlyOnceWith({ projectId: "proj_sample", key: "sourceClonePath", value: "/example/process" });
  expect(detail).toHaveBeenCalledTimes(2);
  await act(async () => { fireEvent.click(page.getByRole("switch", { name: "Own rules source" })); });
  expect(set).toHaveBeenLastCalledWith({ projectId: "proj_sample", key: "sourceEnabled", value: true });
  expect(page.getByText(/Not enabled: skills also in another enabled project/)).toBeTruthy();
  expect(page.getByRole("switch", { name: "Own rules source" }).getAttribute("aria-checked")).toBe("false");
  await act(async () => { fireEvent.change(page.getByLabelText("Launch script"), { target: { value: "tools/spawn.py" } }); });
  const sent = write.mock.lastCall![0].values;
  expect(sent.script).toBe("tools/spawn.py");
  for (const key of Object.keys(sourceValues)) expect(sent).not.toHaveProperty(key);
});

it("shows the Skills folder that the server stored after the field is cleared", async () => {
  const set = vi.fn(async ({ key }) => ({ [key]: ".bb/skills" }));
  const page = sourcePage({ sourceEnabled: true, sourceSkillsDir: ".bb/skills" },
    { "source.detail": () => ({ supplier: "none", detail: null }), "config.set": set });
  const skills = await page.findByLabelText("Skills folder") as HTMLInputElement;
  await act(async () => { fireEvent.change(skills, { target: { value: "" } }); });
  await act(async () => { fireEvent.blur(skills); });
  expect(skills.value).toBe(".bb/skills");
  await act(async () => { fireEvent.blur(skills); });
  expect(set).toHaveBeenCalledExactlyOnceWith({ projectId: "proj_sample", key: "sourceSkillsDir", value: "" });
});

it.each([
  ["own", "script", ["Launch script", "Execution machine"], ["Builder repository", "Builder branch"]],
  ["none", "script", ["Builder repository", "Builder branch", "Launch script"], []],
  ["own", "instruction", ["Launch instruction file"], ["Launch instructions"]],
  ["none", "instruction", ["Launch instructions"], ["Launch instruction file"]],
])("shows the launch rows that a %s source makes effective in %s mode", async (supplier, method, shown, hidden) => {
  for (const slot of ["page", "settings"] as const) {
    const view = sourcePage({ method }, { "source.detail": () => ({ supplier, detail: supplier === "own" ? sourceDetail : null }) }, slot);
    await view.findByLabelText("Launch method");
    await waitFor(() => expect(hidden.filter(label => view.queryByLabelText(label))).toEqual([]));
    for (const label of shown) expect(view.getByLabelText(label)).toBeTruthy();
    cleanup();
  }
});

it.each([
  ["own", { instruction: "Review the task.", instructionFile: "" }, false],
  ["own", { instruction: "", instructionFile: "docs/launch.md" }, true],
  ["none", { instruction: "", instructionFile: "docs/launch.md" }, false],
  ["none", { instruction: "Review the task.", instructionFile: "" }, true],
  [undefined, { instruction: "Review the task.", instructionFile: "" }, true],
  [undefined, { instruction: "", instructionFile: "docs/launch.md" }, true],
])("enables a %s-source project only with the instruction field its launch reads: %o", async (supplier, values, allowed) => {
  const write = vi.fn(async ({ values }) => values);
  const page = sourcePage({ method: "instruction", ...values }, {
    "source.detail": () => { if (!supplier) throw new Error("unavailable"); return { supplier, detail: supplier === "own" ? sourceDetail : null }; },
    "settings.write": write,
  });
  await page.findByText(!supplier ? /Could not read the rules source/ : supplier === "own" ? "release-check"
    : /This project has no rules source/);
  await act(async () => { fireEvent.click(page.getByRole("switch", { name: "Enable spawn gate for this project" })); });
  expect(write).toHaveBeenCalledTimes(allowed ? 1 : 0);
  expect(!!page.queryByText(/before enabling Spawn Gate/)).toBe(!allowed);
});

it.each([
  ["own", "Launch instruction file", { instruction: "Review the task.", instructionFile: "docs/launch.md" }],
  ["none", "Launch instructions", { instruction: "Review the task.", instructionFile: "docs/launch.md" }],
])("does not save an enabled %s-source project with an empty %s", async (supplier, label, values) => {
  const write = vi.fn(async ({ values }) => values);
  const page = sourcePage({ enabled: true, method: "instruction", ...values },
    { "source.detail": () => ({ supplier, detail: supplier === "own" ? sourceDetail : null }), "settings.write": write });
  await page.findByText(supplier === "own" ? "release-check" : /This project has no rules source/);
  await act(async () => { fireEvent.change(page.getByLabelText(label), { target: { value: "" } }); });
  expect(write).not.toHaveBeenCalled();
});

it("shows the own source's rules, skills and skip reasons", async () => {
  let answer = sourceDetail;
  const detail = vi.fn(() => ({ supplier: "own", detail: answer }));
  const page = sourcePage({ sourceEnabled: true, sourceClonePath: "/example/process", sourceBranch: "main" }, { "source.detail": detail });
  const root = await page.findByRole("region", { name: "Root file" });
  expect(root.textContent).toContain("17 / 4,096 characters");
  expect(root.querySelector("pre")!.textContent).toBe("# Project process");
  expect(page.getByText("/example/process")).toBeTruthy();
  expect(page.getByText("release-check")).toBeTruthy();
  expect(page.getByRole("region", { name: "Skipped skills" }).textContent).toContain("draft-skill · not linked yet");
  // Folder and branch come from the same answer as the rest, not from the settings read on opening.
  answer = { ...sourceDetail, clonePath: "/example/other", branch: "release" };
  await act(async () => { fireEvent.click(page.getByRole("button", { name: "Refresh" })); });
  expect(detail).toHaveBeenCalledTimes(2);
  expect(page.getByText("/example/other").parentElement!.textContent).toBe("/example/other · branch release");
});

const listedRole = (key: string, label: string, over: Record<string, unknown> = {}) =>
  ({ key, label, source: "none", file: null, length: null, problem: null, models: [], ...over });
const roleList = (over: Record<string, unknown> = {}) => ({ editable: true, reason: null, catalogAvailable: true, bundledBuilder: true, room: 30_400, roles: [
  listedRole("impl", "Implementer", { source: "config", length: 40, models: ["codex · example-model · high", "claude-code · example-model"] }),
  listedRole("review", "Reviewer", { source: "file", file: "roles/reviewer.md", length: 2_045 }),
  listedRole("critic", "Critic", { source: "file", file: "roles/critic.md", length: 1_916 }),
  listedRole("plan-review", "Plan reviewer", { source: "file", file: "roles/critic.md", length: 1_916 }),
  listedRole("qa", "QA"),
], ...over });
const open = async (element: HTMLElement) => { await act(async () => { fireEvent.click(element); }); };

it("sums up role files that cannot be added, with sourceEnabled off, and keeps role settings out of the launch form's save", async () => {
  let gate = true;
  const roles = () => ({ enabled: true, gateEnabled: gate, catalogAvailable: true, catalog: [], files: [
    { role: "review", label: "Reviewer", file: "roles/reviewer.md", ok: false, length: null, reason: "/example/process/roles/reviewer.md cannot be read" },
  ] });
  const write = vi.fn(async ({ values }) => values);
  const page = sourcePage({ enabled: true, sourceClonePath: "/example/process", sourceBranch: "main", rolesEnabled: true, roleWrites: true, rolePushAccount: "example",
    roleFiles: { review: "roles/reviewer.md" } }, {
    "source.detail": () => ({ supplier: "none", detail: null, roles: roles() }),
    "settings.write": write,
  });
  expect(await page.findByText("Role files: 1 of 1 cannot be added. See Roles below.")).toBeTruthy();
  expect(page.queryByRole("combobox", { name: "Add role file" })).toBeNull();
  expect(page.queryByRole("button", { name: "Refresh" })).toBeNull();
  gate = false;
  await open(page.getByRole("switch", { name: "Enable spawn gate for this project" }));
  expect(await page.findByText("Role files are not added while Spawn Gate is off.")).toBeTruthy();
  expect(page.getByText("Spawn Gate is off for this project, so role files are not added.")).toBeTruthy();

  await act(async () => { fireEvent.change(page.getByLabelText("Launch script"), { target: { value: "tools/spawn.py" } }); });
  const sent = write.mock.lastCall![0].values;
  for (const key of ["rolesEnabled", "roleFiles", "roleWrites", "rolePushAccount"]) expect(sent).not.toHaveProperty(key);
});

it("offers the write switches only where they can enable editing and saves the push account alone", async () => {
  const none = () => ({ supplier: "none", detail: null });
  const set = vi.fn(async ({ key, value }) => ({ [key]: value }));
  const folder = { sourceClonePath: "/example/process", sourceBranch: "main" };
  const off = sourcePage({ ...folder, rolesEnabled: false }, { "source.detail": none, "roles.list": () => roleList({ editable: false, reason: "role files are off" }) });
  await off.findByRole("switch", { name: "Role files" });
  await off.findByText("Read-only: role files are off");
  expect(off.queryByRole("switch", { name: "Role writes" })).toBeNull();
  cleanup();
  const other = sourcePage({ ...folder, rolesEnabled: true }, { "source.detail": none, "roles.list": () => roleList({ editable: false, reason: "not bundled", bundledBuilder: false }) });
  await other.findByText("Read-only: not bundled");
  expect(other.queryByRole("switch", { name: "Role writes" })).toBeNull();
  cleanup();

  const page = sourcePage({ ...folder, rolesEnabled: true }, { "source.detail": none, "roles.list": () => roleList(), "config.set": set });
  const writes = await page.findByRole("switch", { name: "Role writes" });
  expect(page.queryByLabelText("Push account")).toBeNull();
  await open(writes);
  expect(set).toHaveBeenLastCalledWith({ projectId: "proj_sample", key: "roleWrites", value: true });
  const account = await page.findByLabelText("Push account");
  await act(async () => { fireEvent.change(account, { target: { value: "not an account" } }); });
  await act(async () => { fireEvent.blur(account); });
  expect(page.getByText("Push account must be a gh account name").getAttribute("role")).toBe("alert");
  await act(async () => { fireEvent.change(account, { target: { value: "example-user_corp" } }); });
  await act(async () => { fireEvent.blur(account); });
  expect(set).toHaveBeenLastCalledWith({ projectId: "proj_sample", key: "rolePushAccount", value: "example-user_corp" });
});

it("shows the roles read-only with the reason", async () => {
  const read = vi.fn(() => ({ text: "Review the change.", hash: "h1", room: 30_400 }));
  const page = sourcePage({}, { "source.detail": () => ({ supplier: "none", detail: null }), "roles.read": read,
    "roles.list": () => roleList({ editable: false, reason: "role writes are off for this project." }) });
  expect(await page.findByText("Read-only: role writes are off for this project.")).toBeTruthy();
  expect(page.getByRole("group", { name: "Reviewer" }).textContent).toContain("roles/reviewer.md2,045No launch entry");
  expect(page.getByRole("group", { name: "Implementer" }).textContent).toContain("Text in builder config");
  expect(page.queryByRole("button", { name: "Add role" })).toBeNull();
  expect(page.queryByRole("button", { name: "Edit Reviewer" })).toBeNull();
  expect(page.queryByRole("button", { name: "Delete Reviewer" })).toBeNull();
  await open(page.getByRole("button", { name: "View Reviewer" }));
  const text = await page.findByLabelText("Text") as HTMLTextAreaElement;
  expect(text.value).toBe("Review the change.");
  expect(text.readOnly).toBe(true);
  expect(page.queryByRole("button", { name: "Save" })).toBeNull();
});

it("saves a role from an earlier text, adds one, and names the sessions that refuse a delete", async () => {
  const read = vi.fn(({ commit }) => ({ text: commit ? "Old text." : "New text.", hash: commit ? "h0" : "h1", room: 30_400 }));
  const versions = [{ commit: "b".repeat(40), date: "2026-01-02T00:00:00Z", subject: "roles: edit critic" }, { commit: "a".repeat(40), date: "2026-01-01T00:00:00Z", subject: "Start the rules" }];
  const save = vi.fn(() => ({}));
  const add = vi.fn(() => ({}));
  const remove = vi.fn(() => ({ blockedBy: [{ card: "EXA-1", threadId: "thr_example", title: "EXA-1 review" }] }));
  const list = vi.fn(() => roleList());
  const page = sourcePage({}, { "source.detail": () => ({ supplier: "none", detail: null }), "roles.list": list, "roles.read": read,
    "roles.history": () => ({ versions }), "roles.save": save, "roles.add": add, "roles.delete": remove });

  await open(await page.findByRole("button", { name: "Edit Critic" }));
  expect(page.getByText(/Plan reviewer uses the same file. A change applies to both./)).toBeTruthy();
  const choose = async (name: RegExp) => {
    fireEvent.keyDown(await page.findByRole("combobox", { name: "History" }), { key: "Enter" });
    const option = await page.findByRole("option", { name });
    await act(async () => { fireEvent.keyDown(option, { key: "Enter" }); });
  };
  const saveButton = () => page.getByRole("button", { name: "Save" }) as HTMLButtonElement;
  // Save waits for the chosen text: not while it is read, and not after a failed read.
  read.mockImplementationOnce(() => { throw new Error("read failed"); });
  await choose(/Start the rules/);
  expect(page.getByRole("alert").textContent).toBe("read failed");
  expect(saveButton().disabled).toBe(true);
  await choose(/Current text/);
  expect(saveButton().disabled).toBe(false);
  let answer!: (value: { text: string; hash: string; room: number }) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }) as never);
  await choose(/Start the rules/);
  expect(saveButton().disabled).toBe(true);
  await act(async () => { answer({ text: "Old text.", hash: "h0", room: 30_400 }); });
  expect(saveButton().disabled).toBe(false);
  expect((page.getByLabelText("Text") as HTMLTextAreaElement).value).toBe("Old text.");
  expect(save).not.toHaveBeenCalled();
  const listed = list.mock.calls.length;
  await open(page.getByRole("button", { name: "Save" }));
  // The expected hash is the current text's, not the earlier one's.
  expect(save).toHaveBeenCalledWith({ projectId: "proj_sample", role: "critic", text: "Old text.", expected: "h1" });
  expect(page.queryByRole("dialog")).toBeNull();
  expect(list.mock.calls.length).toBeGreaterThan(listed);

  await open(page.getByRole("button", { name: "Edit Implementer" }));
  expect(page.getByRole("dialog").textContent).toContain("Saving moves it to roles/impl.md");
  await open(page.getByRole("button", { name: "Cancel" }));

  await open(page.getByRole("button", { name: "Add role" }));
  await act(async () => { fireEvent.change(page.getByLabelText("Key"), { target: { value: "security" } }); });
  await act(async () => { fireEvent.change(page.getByLabelText("Label"), { target: { value: "Security" } }); });
  await act(async () => { fireEvent.change(page.getByLabelText("Text"), { target: { value: "Look for holes." } }); });
  const dialog = page.getByRole("dialog");
  expect(dialog.textContent).toContain("codex · example-model · high, then claude-code · example-model");
  await open([...dialog.querySelectorAll("button")].find(button => button.textContent === "Add role")!);
  expect(add).toHaveBeenCalledWith({ projectId: "proj_sample", key: "security", label: "Security", text: "Look for holes.", modelsFrom: "impl" });

  await open(page.getByRole("button", { name: "Delete Reviewer" }));
  await open(page.getByRole("button", { name: "Delete role" }));
  expect(await page.findByText("Not deleted: 1 session works with this role.")).toBeTruthy();
  expect(page.getByRole("dialog").textContent).toContain("EXA-1 · EXA-1 review · thr_example");
  expect(page.queryByRole("button", { name: "Delete role" })).toBeNull();
});

it("edits role files through pull requests: the state, the pending text, and a re-read while it is checked", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const pr = { number: 12, url: "https://example.test/pull/12", state: "failed", autoMerge: true, check: "rules-check", checkUrl: "https://example.test/run", detail: ["docs/index.md:3 No such heading."] };
  let state = "failed";
  const list = vi.fn(() => roleList({ cardMode: true, pullRequests: true, branch: "main", pullRequestError: null, roles: [
    listedRole("review", "Reviewer", { source: "file", file: "roles/reviewer.md", length: 99, pr: { ...pr, state } }),
    listedRole("qa", "QA", { pr: null }),
  ] }));
  const save = vi.fn(() => ({}));
  const page = sourcePage({}, { "source.detail": () => ({ supplier: "none", detail: null }), "roles.list": list, "roles.save": save,
    "roles.read": () => ({ text: "Current.", hash: "h1", room: 30_400, pending: { number: 12, text: "Pending text." } }),
    "roles.history": () => ({ versions: [{ commit: "a".repeat(40), date: "2026-01-01T00:00:00Z", subject: "Start the rules" }], keepNewest: true }) });

  expect((await page.findByRole("group", { name: "Reviewer" })).textContent).toContain("PR #12 · check failed");
  const note = page.getByText("main", { selector: "code" }).parentElement!;
  expect(note.textContent).toBe("Card launch: this page edits the text of roles that have a file. main accepts only pull requests: Save opens one.");
  expect(page.queryByText("Models")).toBeNull();
  expect(page.queryByRole("button", { name: "Add role" })).toBeNull();
  expect(page.queryByRole("button", { name: "Delete Reviewer" })).toBeNull();
  expect(page.getByRole("button", { name: "View QA" })).toBeTruthy();

  await open(page.getByRole("button", { name: "Edit Reviewer" }));
  const dialog = page.getByRole("dialog");
  for (const text of ["Check failed: rules-check", "docs/index.md:3 No such heading.", "Open pull request #12", "Open check",
    "13 characters of 30,400 · current text 8", "To drop this edit, choose Current text and save.", "Save opens a pull request that merges after the checks."]) {
    expect(dialog.textContent).toContain(text);
  }
  expect((page.getByLabelText("Text") as HTMLTextAreaElement).value).toBe("Pending text.");
  expect(page.getByRole("combobox", { name: "History" }).textContent).toBe("Pending edit (PR #12)");
  state = "checking";
  await open(page.getByRole("button", { name: "Save" }));
  expect(save).toHaveBeenCalledWith({ projectId: "proj_sample", role: "review", text: "Pending text.", expected: "h1" });
  expect(page.getByRole("group", { name: "Reviewer" }).textContent).toContain("PR #12 · checking");
  const row = page.getByRole("group", { name: "Reviewer" });
  expect(row.querySelector(".animate-spin")).toBeTruthy();
  await open(page.getByRole("button", { name: "Edit Reviewer" }));
  expect(page.getByRole("status").querySelector(".animate-spin")).toBeTruthy();
  const reads = list.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(list.mock.calls.length).toBe(reads + 1);
  state = "merged";
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(row.querySelector(".animate-spin")).toBeNull();
  expect(page.getByRole("status").querySelector(".animate-spin")).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  expect(list.mock.calls.length).toBe(reads + 2);
  vi.useRealTimers();
});

it("shows a spinner and prevents another save while the pull request opens", async () => {
  let reject!: (error: Error) => void;
  const save = vi.fn(() => new Promise((_resolve, fail) => { reject = fail; }));
  const page = sourcePage({}, { "source.detail": () => ({ supplier: "none", detail: null }),
    "roles.list": () => roleList({ pullRequests: true, branch: "main" }),
    "roles.read": () => ({ text: "Current.", hash: "h1", room: 100 }),
    "roles.history": () => ({ versions: [] }), "roles.save": save });
  await open(await page.findByRole("button", { name: "Edit Reviewer" }));
  await page.findByLabelText("Text");
  const button = page.getByRole("button", { name: "Save" }) as HTMLButtonElement;
  await open(button);
  expect(button.disabled).toBe(true);
  expect(button.querySelector(".animate-spin")).toBeTruthy();
  fireEvent.click(button);
  expect(save).toHaveBeenCalledTimes(1);
  await act(async () => { reject(new Error("Offline")); });
  expect(button.disabled).toBe(false);
  expect(button.querySelector(".animate-spin")).toBeNull();
});

it.each(["failed", "conflict", "behind", "waiting", "merged", "closed"])("does not spin for pull request state %s", async state => {
  const pr = { number: 12, url: "https://example.test/pull/12", state, autoMerge: true, check: "rules", detail: [] };
  const page = sourcePage({}, { "source.detail": () => ({ supplier: "none", detail: null }),
    "roles.list": () => roleList({ pullRequests: true, branch: "main", roles: [listedRole("review", "Reviewer", { file: "roles/reviewer.md", pr })] }),
    "roles.read": () => ({ text: "Current.", hash: "h1", room: 100 }), "roles.history": () => ({ versions: [] }) });
  const row = await page.findByRole("group", { name: "Reviewer" });
  expect(row.querySelector(".animate-spin")).toBeNull();
  await open(page.getByRole("button", { name: "Edit Reviewer" }));
  expect(page.getByRole("status").querySelector(".animate-spin")).toBeNull();
});
