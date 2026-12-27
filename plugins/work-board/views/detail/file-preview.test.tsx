// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeTask, rpcInput, taskTab } from "../../test-fixtures.js";
import { attachmentDownloadUrl } from "../../shared/attachments.js";

const { saveFile } = vi.hoisted(() => ({ saveFile: vi.fn(async () => "started") }));
vi.mock("@get-bb/plugin-sdk/app", async (actual) => ({ ...await actual<object>(), experimental_saveFile: saveFile }));

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

const app = await loadPluginApp(() => import("../../app"));

afterEach(() => { cleanup(); vi.restoreAllMocks(); saveFile.mockClear(); });

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const task = makeTask({
  id: "01HZZZZZZZZZZZZZZZZZZZZZT5", projectId: PROJECT_ID, number: 5, key: "TSK-5", title: "Read a report", position: 1,
  description: `See [the log](${attachmentDownloadUrl("linked")}).`,
});
const attachment = (id: string, fileName: string, commentId: string | null = null) => ({
  id, fileName, commentId, taskId: commentId ? null : task.id, mime: "application/octet-stream", sizeBytes: 12, isImage: false, createdAt: "2026-07-15T00:00:00.000Z",
});
const comment = {
  id: "comment_example", taskId: task.id, kind: "user", authorName: "Example", body: "Report attached", threadId: null, presetName: null,
  threadTitle: null, provider: null, evidence: false, decision: false, decisionDelivery: null, notifiedCount: 0, createdAt: "2026-07-15T00:00:00.000Z",
};

function render(surface: "page" | "tab" | "hosted", panel: boolean) {
  const options = {
    openFilePreview: () => panel,
    sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_example", projectId: "proj_example" }) } },
    rpc: {
      listTaskDependencies: () => ({ blockedBy: [], blocks: [] }),
      listProjects: () => ({ projects: [{ id: PROJECT_ID, name: "Example", prefix: "TSK", nextTaskNumber: 6, color: "blue", folderId: null, linkedBbProjectId: null, planning: "optional", createdAt: "2026-07-15T00:00:00.000Z" }] }),
      listFolders: () => ({ folders: [] }),
      listPresets: () => ({ presets: [] }),
      sidebarSummary: () => ({ projects: [] }),
      getTaskByKey: () => ({ task }),
      listTasks: () => ({ tasks: [] }),
      listLabels: () => ({ labels: [] }),
      listAttachments: (input: unknown) => ({ attachments: rpcInput(input).taskId ? [attachment("card", "report.md"), attachment("archive", "bundle.zip")] : [attachment("reply", "journal.log", comment.id)] }),
      listTaskThreads: () => ({ taskThreads: [] }),
      listTaskPullRequests: () => ({ pullRequests: [], unavailableThreadIds: [] }),
      listQuestions: () => ({ questions: [] }),
      listComments: () => ({ comments: [comment], revision: "1" }),
      listCommentThreads: () => ({ threads: [], complete: true }),
      listBbProjects: () => ({ bbProjects: [] }),
      listTaskCardMeta: () => ({ metadata: [] }),
      questionCounts: () => ({ counts: [] }),
      threadTasks: () => ({ tasks: [] }),
      previewAttachment: (input: unknown) => {
        const id = String(rpcInput(input).attachmentId);
        return { fileName: `${id}.txt`, isImage: false, target: id === "archive" ? null : { hostId: "host_example", path: `/data/${id}.txt` } };
      },
    },
  };
  if (surface === "hosted") return renderSlot(app.appOverlays.find((registration) => registration.id === "board-hosts")!, {}, options);
  return surface === "page"
    ? renderSlot(app.navPanels[0]!, { subPath: "task/TSK-5" }, options)
    : renderSlot(taskTab(app), { threadId: "thr_example", environment: null }, { ...options, experimental_fixedTabTarget: { tabId: "task", target: { taskKey: "TSK-5" } } });
}

const previews = (slot: ReturnType<typeof render>) =>
  slot.inspection.navigateCalls.flatMap((call) => call.method === "experimental_openFilePreview" ? [call.options.target] : []);
const target = (id: string) => ({ kind: "host", hostId: "host_example", path: `/data/${id}.txt` });

describe.each(["page", "tab"] as const)("attachment files in the card on the %s", (surface) => {
  it("open in bb's preview from the card, a comment and a link in text", async () => {
    const slot = render(surface, true);
    fireEvent.click(await slot.findByRole("link", { name: /report\.md/ }));
    fireEvent.click(await slot.findByRole("link", { name: /journal\.log/ }));
    fireEvent.click(await slot.findByRole("link", { name: "the log" }));
    await waitFor(() => expect(previews(slot)).toEqual([target("card"), target("reply"), target("linked")]));
    expect(saveFile).not.toHaveBeenCalled();
  });

  it("downloads a file bb cannot show at once", async () => {
    const slot = render(surface, true);
    fireEvent.click(await slot.findByRole("link", { name: /bundle\.zip/ }));
    await waitFor(() => expect(saveFile).toHaveBeenCalledWith({ url: attachmentDownloadUrl("archive"), fileName: "archive.txt" }));
    expect(previews(slot)).toEqual([]);
  });

  it("downloads where there is no panel", async () => {
    const slot = render(surface, false);
    fireEvent.click(await slot.findByRole("link", { name: /report\.md/ }));
    await waitFor(() => expect(saveFile).toHaveBeenCalledWith({ url: attachmentDownloadUrl("card"), fileName: "card.txt" }));
  });
});

it("asks the host of a hosted board to show a text file, and downloads it when the host does not", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  for (const [name, value] of [["data-work-board-host", "board"], ["data-thread-id", "thr_example"], ["data-task-key", "TSK-5"]] as const) host.setAttribute(name, value);
  const asked: unknown[] = [];
  const take = (event: Event) => { asked.push((event as CustomEvent<{ target: unknown }>).detail.target); event.preventDefault(); };
  host.addEventListener("work-board:open-file", take);
  try {
    render("hosted", false);
    const link = await waitFor(() => within(host).getByRole("link", { name: /report\.md/ }));
    fireEvent.click(link);
    await waitFor(() => expect(asked).toEqual([target("card")]));
    expect(saveFile).not.toHaveBeenCalled();
    host.removeEventListener("work-board:open-file", take);
    fireEvent.click(link);
    await waitFor(() => expect(saveFile).toHaveBeenCalledWith({ url: attachmentDownloadUrl("card"), fileName: "card.txt" }));
  } finally {
    host.remove();
  }
});
