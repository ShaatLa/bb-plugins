// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { rpcInput } from "../../test-fixtures.js";

if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

if (!window.matchMedia) {
  window.matchMedia = (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
}

const app = await loadPluginApp(() => import("../../app"));
const { derivePrefix } = await import("./shared.js");
const { describePresetEnvironment, savePresetDraft } = await import(
  "./preset-dialog.js"
);

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";

const project = {
  id: PROJECT_ID,
  name: "Tasks Plugin",
  prefix: "TSK",
  nextTaskNumber: 5,
  color: "blue",
  folderId: null,
  linkedBbProjectId: null,
  createdAt: "2026-07-15T00:00:00.000Z",
};

describe("derivePrefix", () => {
  it("suggests initials for multi-word names and letters otherwise", () => {
    expect(derivePrefix("Tasks Plugin")).toBe("TP");
    expect(derivePrefix("Connect")).toBe("CON");
    expect(derivePrefix("home-lab v2")).toBe("HLV");
    expect(derivePrefix("2fa Rollout")).toBe("R");
    expect(derivePrefix("123")).toBe("");
    expect(derivePrefix("a b c d e f g h i j k l")).toHaveLength(10);
  });
});

const MACHINES = [{ id: "mach_1", name: "Sawyer Air" }];

function presetRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "01HZZZZZZZZZZZZZZZZZZZZZE1",
    name: "FB3 BE live worktree",
    providerId: "claude-code",
    modelId: "claude-sonnet-5",
    reasoningLevel: "medium",
    serviceTier: null,
    permissionMode: "accept-edits",
    environmentKind: "new-worktree",
    baseBranch: "main",
    machineId: "mach_1",
    instructions: "",
    builtin: false,
    createdAt: "2026-07-15T00:00:00.000Z",
    ...overrides,
  };
}

describe("describePresetEnvironment", () => {
  it("summarizes worktree presets and falls back to defaults and raw ids", () => {
    expect(describePresetEnvironment(presetRow() as never, MACHINES)).toBe(
      "Worktree · main · Sawyer Air",
    );
    expect(
      describePresetEnvironment(
        presetRow({ baseBranch: null, machineId: null }) as never,
        MACHINES,
      ),
    ).toBe("Worktree · default · default");
    expect(
      describePresetEnvironment(
        presetRow({ machineId: "mach_gone" }) as never,
        MACHINES,
      ),
    ).toBe("Worktree · main · mach_gone");
    expect(
      describePresetEnvironment(
        presetRow({ environmentKind: "project-default" }) as never,
        MACHINES,
      ),
    ).toBe("Project default");
  });
});

describe("savePresetDraft", () => {
  const draft = {
    name: "FB3",
    providerId: "claude-code",
    modelId: "claude-sonnet-5",
    reasoningLevel: "medium",
    serviceTier: undefined,
    permissionMode: "accept-edits",
    environmentKind: "new-worktree",
    baseBranch: " main ",
    machineId: "mach_1",
    instructions: "",
  } as const;

  function captureRpc() {
    const calls: Array<{ method: string; input: unknown }> = [];
    const rpc = {
      call: (method: string, input: unknown) => {
        calls.push({ method, input });
        return Promise.resolve({});
      },
    };
    return { calls, rpc: rpc as never };
  }

  it("sends trimmed worktree targets on create", async () => {
    const { calls, rpc } = captureRpc();
    await savePresetDraft(rpc, null, draft);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("createPreset");
    expect(calls[0]!.input).toMatchObject({
      environmentKind: "new-worktree",
      baseBranch: "main",
      machineId: "mach_1",
    });
  });

  it("nulls stale targets when the kind is project-default", async () => {
    const { calls, rpc } = captureRpc();
    await savePresetDraft(rpc, presetRow() as never, {
      ...draft,
      environmentKind: "project-default",
    });
    expect(calls[0]!.method).toBe("updatePreset");
    expect(calls[0]!.input).toMatchObject({
      presetId: presetRow().id,
      environmentKind: "project-default",
      baseBranch: null,
      machineId: null,
    });
  });

  it("maps empty worktree targets to nulls (defaults)", async () => {
    const { calls, rpc } = captureRpc();
    await savePresetDraft(rpc, null, {
      ...draft,
      baseBranch: "",
      machineId: "",
    });
    expect(calls[0]!.input).toMatchObject({
      environmentKind: "new-worktree",
      baseBranch: null,
      machineId: null,
    });
  });
});

describe("PresetDialog environment section", () => {
  function renderManagePresets(
    presets: unknown[],
    rpcOverrides: Record<string, unknown> = {},
  ) {
    return renderSlot(
      app.navPanels[0]!,
      { subPath: "manage" },
      {
        rpc: {
          "config.get": (raw: unknown) => ({ projectId: rpcInput(raw).projectId, values: { dodEnabled: "off" } }),
          listProjects: () => ({ projects: [project] }),
          listFolders: () => ({ folders: [] }),
          listPresets: () => ({ presets }),
          sidebarSummary: () => ({ projects: [] }),
          listTasks: () => ({ tasks: [] }),
          listLabels: () => ({ labels: [] }),
          listMachines: () => ({ machines: MACHINES }),
          ...rpcOverrides,
        },
      },
    );
  }

  it("shows the environment column and hydrates a worktree preset", async () => {
    const slot = renderManagePresets([presetRow({ reasoningLevel: "ultra" })]);
    fireEvent.mouseDown(await slot.findByRole("tab", { name: "Presets" }));
    await slot.findByText("Worktree · main · Sawyer Air");
    fireEvent.click(
      slot.getByRole("button", { name: "Edit preset FB3 BE live worktree" }),
    );
    const branch = (await slot.findByLabelText(
      "Base branch",
    )) as HTMLInputElement;
    expect(branch.value).toBe("main");
    expect(branch.placeholder).toMatch(/default base/i);
    expect(slot.getByLabelText("Machine")).toBeDefined();
    await waitFor(() =>
      expect(
        (slot.getByLabelText("Reasoning level") as HTMLInputElement).value,
      ).toBe("ultra"),
    );
    expect(
      slot.getByTestId("bb-provider-model-picker").dataset.routingKind,
    ).toBe("host");
    expect(slot.getByTestId("bb-provider-model-picker").dataset.routingId).toBe(
      "mach_1",
    );
    expect(slot.getByTestId("bb-permission-mode-picker").dataset.align).toBe(
      "start",
    );
  });

  it("hides worktree fields for project-default presets", async () => {
    const slot = renderManagePresets([
      presetRow({
        name: "Default env",
        environmentKind: "project-default",
        baseBranch: null,
        machineId: null,
      }),
    ]);
    fireEvent.mouseDown(await slot.findByRole("tab", { name: "Presets" }));
    await slot.findByText("Project default");
    fireEvent.click(
      slot.getByRole("button", { name: "Edit preset Default env" }),
    );
    await slot.findByLabelText("Execution environment");
    expect(slot.queryByLabelText("Base branch")).toBeNull();
    expect(slot.queryByLabelText("Machine")).toBeNull();
  });

  it("saves the host picker's provider, model, reasoning, and tier together", async () => {
    const updates: Array<Record<string, unknown>> = [];
    const slot = renderManagePresets([presetRow()], {
      updatePreset: (raw: unknown) => {
        const input = rpcInput(raw);
        updates.push(input);
        return { preset: { ...presetRow(), ...input } };
      },
    });
    fireEvent.mouseDown(await slot.findByRole("tab", { name: "Presets" }));
    fireEvent.click(
      await slot.findByRole("button", {
        name: "Edit preset FB3 BE live worktree",
      }),
    );

    fireEvent.change(await slot.findByLabelText("Provider ID"), {
      target: { value: "codex" },
    });
    fireEvent.change(slot.getByLabelText("Model"), {
      target: { value: "gpt-5.6-sol" },
    });
    fireEvent.change(slot.getByLabelText("Reasoning level"), {
      target: { value: "high" },
    });
    fireEvent.change(slot.getByLabelText("Service tier"), {
      target: { value: "fast" },
    });
    fireEvent.click(
      slot.getByRole("button", { name: "Apply execution selection" }),
    );
    fireEvent.click(slot.getByRole("button", { name: "Save preset" }));

    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toMatchObject({
      providerId: "codex",
      modelId: "gpt-5.6-sol",
      reasoningLevel: "high",
      serviceTier: "fast",
    });
  });
});

describe("Manage folders", () => {
  const parentFolder = {
    id: "01HZZZZZZZZZZZZZZZZZZZZZF1",
    name: "bb",
    parentFolderId: null,
    createdAt: "2026-07-15T00:00:00.000Z",
  };
  const childFolder = {
    id: "01HZZZZZZZZZZZZZZZZZZZZZF2",
    name: "archive",
    parentFolderId: parentFolder.id,
    createdAt: "2026-07-15T00:00:00.000Z",
  };

  function renderFolders(overrides: Record<string, unknown> = {}) {
    return renderSlot(
      app.navPanels[0]!,
      { subPath: "manage" },
      {
        rpc: {
          "config.get": (raw: unknown) => ({ projectId: rpcInput(raw).projectId, values: { dodEnabled: "off" } }),
          listProjects: () => ({
            projects: [{ ...project, folderId: parentFolder.id }],
          }),
          listFolders: () => ({ folders: [parentFolder, childFolder] }),
          listPresets: () => ({ presets: [] }),
          sidebarSummary: () => ({ projects: [] }),
          listTasks: () => ({ tasks: [] }),
          listLabels: () => ({ labels: [] }),
          ...overrides,
        },
      },
    );
  }

  it("deletes a folder after naming what the delete unfiles", async () => {
    const deleteCalls: Array<Record<string, unknown>> = [];
    const slot = renderFolders({
      deleteFolder: (input: Record<string, unknown>) => {
        deleteCalls.push(input);
        return {
          deleted: true,
          movedProjectIds: [PROJECT_ID],
          movedFolderIds: [childFolder.id],
        };
      },
    });
    fireEvent.mouseDown(await slot.findByRole("tab", { name: "Folders" }));
    fireEvent.click(
      await slot.findByRole("button", { name: "Delete folder bb" }),
    );

    await slot.findByText(/1 project and 1 subfolder.*top level.*no tasks.*deleted/i);
    fireEvent.click(slot.getByRole("button", { name: "Delete folder" }));
    await waitFor(() => expect(deleteCalls).toHaveLength(1));
    expect(deleteCalls[0]).toMatchObject({ folderId: parentFolder.id });
  });

  it("withholds the delete impact until the project list has loaded", async () => {
    let releaseProjects: (() => void) | undefined;
    const projectsLoaded = new Promise<void>((resolve) => {
      releaseProjects = resolve;
    });
    const deleteCalls: Array<Record<string, unknown>> = [];
    const slot = renderFolders({
      listProjects: async () => {
        await projectsLoaded;
        return { projects: [{ ...project, folderId: parentFolder.id }] };
      },
      deleteFolder: (input: Record<string, unknown>) => {
        deleteCalls.push(input);
        return {
          deleted: true,
          movedProjectIds: [PROJECT_ID],
          movedFolderIds: [childFolder.id],
        };
      },
    });
    fireEvent.mouseDown(await slot.findByRole("tab", { name: "Folders" }));
    fireEvent.click(
      await slot.findByRole("button", { name: "Delete folder bb" }),
    );

    await slot.findByText(/checking.*folder/i);
    expect(slot.queryByText(/The folder is empty/)).toBeNull();
    const confirm = slot.getByRole("button", { name: "Delete folder" });
    expect(confirm).toHaveProperty("disabled", true);
    fireEvent.click(confirm);
    expect(deleteCalls).toHaveLength(0);

    releaseProjects!();
    await slot.findByText(/1 project and 1 subfolder.*top level.*no tasks.*deleted/i);
    await waitFor(() =>
      expect(
        slot.getByRole("button", { name: "Delete folder" }),
      ).toHaveProperty("disabled", false),
    );
    fireEvent.click(slot.getByRole("button", { name: "Delete folder" }));
    await waitFor(() => expect(deleteCalls).toHaveLength(1));
  });

  it("reports a failed project load instead of an empty folder", async () => {
    const slot = renderFolders({
      listProjects: () => {
        throw new Error("projects unavailable");
      },
    });
    fireEvent.mouseDown(await slot.findByRole("tab", { name: "Folders" }));
    fireEvent.click(
      await slot.findByRole("button", { name: "Delete folder bb" }),
    );
    await slot.findByText(/projects unavailable/i);
    expect(slot.getByRole("button", { name: "Delete folder" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("blocks deleting on stale rows after a refresh fails", async () => {
    let projectsUnavailable = false;
    const deleteCalls: Array<Record<string, unknown>> = [];
    const slot = renderFolders({
      listProjects: () => {
        if (projectsUnavailable) throw new Error("projects unavailable");
        return { projects: [{ ...project, folderId: parentFolder.id }] };
      },
      deleteFolder: (input: Record<string, unknown>) => {
        deleteCalls.push(input);
        return { deleted: true, movedProjectIds: [], movedFolderIds: [] };
      },
    });
    fireEvent.mouseDown(await slot.findByRole("tab", { name: "Folders" }));
    fireEvent.click(
      await slot.findByRole("button", { name: "Delete folder bb" }),
    );
    await slot.findByText(/1 project and 1 subfolder.*top level.*no tasks.*deleted/i);
    fireEvent.click(slot.getByRole("button", { name: "Cancel" }));

    projectsUnavailable = true;
    await slot.behavior.emitRealtime("projects:changed", {
      projectId: PROJECT_ID,
    });
    fireEvent.click(
      await slot.findByRole("button", { name: "Delete folder bb" }),
    );
    await slot.findByText(/projects unavailable/i);
    expect(slot.queryByText(/move to the top level/)).toBeNull();
    const confirm = slot.getByRole("button", { name: "Delete folder" });
    expect(confirm).toHaveProperty("disabled", true);
    fireEvent.click(confirm);
    expect(deleteCalls).toHaveLength(0);
  });

  it("surfaces a failed delete instead of silently closing", async () => {
    const slot = renderFolders({
      deleteFolder: () => {
        throw new Error("Folder not found");
      },
    });
    fireEvent.mouseDown(await slot.findByRole("tab", { name: "Folders" }));
    fireEvent.click(
      await slot.findByRole("button", { name: "Delete folder archive" }),
    );
    await slot.findByText(/folder is empty/i);
    fireEvent.click(slot.getByRole("button", { name: "Delete folder" }));
    await slot.findByRole("alert");
  });

  it("treats deleted: false as a conflict and refetches", async () => {
    let folderCalls = 0;
    const slot = renderFolders({
      listFolders: () => {
        folderCalls += 1;
        return { folders: [parentFolder, childFolder] };
      },
      deleteFolder: () => ({
        deleted: false,
        movedProjectIds: [],
        movedFolderIds: [],
      }),
    });
    fireEvent.mouseDown(await slot.findByRole("tab", { name: "Folders" }));
    fireEvent.click(
      await slot.findByRole("button", { name: "Delete folder archive" }),
    );
    await slot.findByText(/folder is empty/i);
    const callsBeforeDelete = folderCalls;
    fireEvent.click(slot.getByRole("button", { name: "Delete folder" }));
    const alert = await slot.findByRole("alert");
    expect(alert.textContent).toMatch(/archive.*already deleted/i);
    await waitFor(() => expect(folderCalls).toBeGreaterThan(callsBeforeDelete));
  });
});

describe("Manage projects", () => {
  async function renderProjects(overrides: Record<string, unknown> = {}) {
    const slot = renderSlot(app.navPanels[0]!, { subPath: "manage" }, {
      rpc: {
          "config.get": (raw: unknown) => ({ projectId: rpcInput(raw).projectId, values: { dodEnabled: "off" } }),
        listProjects: () => ({ projects: [project] }),
        listFolders: () => ({ folders: [] }),
        listPresets: () => ({ presets: [] }),
        listLabels: () => ({ labels: [] }),
        listBbProjects: () => ({ bbProjects: [] }),
        ...overrides,
      },
    });
    fireEvent.mouseDown(await slot.findByRole("tab", { name: "Projects" }));
    return slot;
  }

  it("opens an existing project from Manage", async () => {
    const slot = await renderProjects();
    const projects = within(await slot.findByRole("tabpanel", { name: "Projects" }));
    fireEvent.click(await projects.findByRole("button", { name: /Tasks Plugin/ }));
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "work-board",
      options: { subPath: PROJECT_ID },
    });
  });

  it("creates another project from Manage using the existing dialog", async () => {
    const createCalls: Array<Record<string, unknown>> = [];
    const slot = await renderProjects({
      createProject: (input: Record<string, unknown>) => {
        createCalls.push(input);
        return { project: { ...project, ...input } };
      },
    });
    fireEvent.click(await slot.findByRole("button", { name: "New project" }));
    fireEvent.change(await slot.findByPlaceholderText("e.g. Tasks Plugin"), {
      target: { value: "Home Lab" },
    });
    fireEvent.click(slot.getByRole("button", { name: "Create project" }));
    await waitFor(() => expect(createCalls).toHaveLength(1));
    expect(createCalls[0]).toMatchObject({ name: "Home Lab", prefix: "HL" });
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel", path: "work-board", options: { subPath: PROJECT_ID },
    });
  });

  it("offers creation when there are no projects", async () => {
    const slot = await renderProjects({ listProjects: () => ({ projects: [] }) });
    await slot.findByText("No projects yet.");
    fireEvent.click(slot.getByRole("button", { name: "New project" }));
    await slot.findByRole("dialog", { name: "New project" });
  });
});

describe("NewProjectDialog", () => {
  function renderEmptyState(overrides: Record<string, unknown> = {}) {
    return renderSlot(
      app.navPanels[0]!,
      { subPath: "" },
      {
        rpc: {
          "config.get": (raw: unknown) => ({ projectId: rpcInput(raw).projectId, values: { dodEnabled: "off" } }),
          listProjects: () => ({ projects: [] }),
          listFolders: () => ({ folders: [] }),
          listPresets: () => ({ presets: [] }),
          sidebarSummary: () => ({ projects: [] }),
          listTasks: () => ({ tasks: [] }),
          ...overrides,
        },
      },
    );
  }

  it("derives the prefix from the name and creates the project", async () => {
    const createCalls: Array<Record<string, unknown>> = [];
    const slot = renderEmptyState({
      createProject: (input: Record<string, unknown>) => {
        createCalls.push(input);
        return { project: { ...project, ...input, id: PROJECT_ID } };
      },
    });
    fireEvent.click(await slot.findByRole("button", { name: /New project/ }));
    fireEvent.change(await slot.findByPlaceholderText("e.g. Tasks Plugin"), {
      target: { value: "Home Lab" },
    });
    expect((slot.getByPlaceholderText("TSK") as HTMLInputElement).value).toBe(
      "HL",
    );
    fireEvent.click(slot.getByRole("button", { name: "Create project" }));
    await waitFor(() => expect(createCalls).toHaveLength(1));
    expect(createCalls[0]).toMatchObject({
      name: "Home Lab",
      prefix: "HL",
      folderId: null,
      linkedBbProjectId: null,
    });
    await waitFor(() =>
      expect(slot.navigateCalls).toContainEqual({
        method: "toPluginPanel",
        path: "work-board",
        options: { subPath: PROJECT_ID },
      }),
    );
  });

  it("flags malformed prefixes before submit", async () => {
    const slot = renderEmptyState();
    fireEvent.click(await slot.findByRole("button", { name: /New project/ }));
    const prefix = slot.getByPlaceholderText("TSK");
    fireEvent.change(prefix, { target: { value: "9x" } });
    expect((prefix as HTMLInputElement).value).toBe("9X");
    await slot.findByText(/uppercase letters.*digits/i);
    expect(
      (
        slot.getByRole("button", {
          name: "Create project",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it("links the personal project from the discovered project picker", async () => {
    const createCalls: Array<Record<string, unknown>> = [];
    const slot = renderEmptyState({
      listBbProjects: () => ({
        bbProjects: [{ id: "proj_personal", name: "Personal" }],
      }),
      createProject: (input: Record<string, unknown>) => {
        createCalls.push(input);
        return { project: { ...project, ...input, id: PROJECT_ID } };
      },
    });
    fireEvent.click(await slot.findByRole("button", { name: /New project/ }));
    fireEvent.change(await slot.findByPlaceholderText("e.g. Tasks Plugin"), {
      target: { value: "Personal Tasks" },
    });
    fireEvent.click(slot.getByLabelText("Linked bb project"));
    fireEvent.click(await slot.findByRole("option", { name: "Personal" }));
    fireEvent.click(slot.getByRole("button", { name: "Create project" }));

    await waitFor(() => expect(createCalls).toHaveLength(1));
    expect(createCalls[0]).toMatchObject({
      linkedBbProjectId: "proj_personal",
    });
    expect(slot.queryByPlaceholderText("proj_…")).toBeNull();
  });
});
