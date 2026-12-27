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

describe("Manage and the sidebar without agent presets", () => {
  it("offers Projects, Labels and Folders in Manage", async () => {
    const slot = renderSlot(app.navPanels[0]!, { subPath: "manage" }, {
      rpc: {
        "config.get": (raw: unknown) => ({ projectId: rpcInput(raw).projectId, values: { dodEnabled: "off" } }),
        listProjects: () => ({ projects: [project] }),
        listFolders: () => ({ folders: [] }),
        listLabels: () => ({ labels: [] }),
      },
    });
    await slot.findByRole("tab", { name: "Labels" });
    expect(slot.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Projects", "Labels", "Folders"]);
    expect(slot.container.textContent).not.toMatch(/preset/i);
  });
});

describe("Manage projects", () => {
  async function renderProjects(overrides: Record<string, unknown> = {}) {
    const slot = renderSlot(app.navPanels[0]!, { subPath: "manage" }, {
      rpc: {
          "config.get": (raw: unknown) => ({ projectId: rpcInput(raw).projectId, values: { dodEnabled: "off" } }),
        listProjects: () => ({ projects: [project] }),
        listFolders: () => ({ folders: [] }),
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
