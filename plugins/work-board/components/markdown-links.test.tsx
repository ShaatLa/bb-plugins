// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import MarkdownIt from "markdown-it";
import { afterEach, expect, it, vi } from "vitest";
import { TasksEditor } from "../editor/tasks-editor";
import { attachmentDownloadUrl } from "../shared/attachments";
import { LinkedText } from "./linked-text";
import { AttachmentLinkPreview, WorkBoardMarkdown } from "./markdown-links";

vi.mock("@get-bb/plugin-sdk/app", async (actual) => ({
  ...await actual<object>(),
  Markdown: ({ content }: { content: string }) =>
    <div dangerouslySetInnerHTML={{ __html: new MarkdownIt().render(content) }} />,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const attachment = attachmentDownloadUrl("example-image");
const task = "/plugins/work-board/work-board/task/EXA-1";
const thread = "/projects/proj_example/threads/thr_example#msg=1";
const text = `[Image](${attachment}) [Other](/foo) [Task](${task}) [Thread](${thread})`;

it.each([
  ["question", <LinkedText text={text} />],
  ["host Markdown", <WorkBoardMarkdown content={text + " [Section](#section)"} />],
  ["read-only editor", <TasksEditor readOnly value={text + " [Section](#section)"} onChange={() => {}} />],
])("keeps the bb window on the current page when opening links in %s", (_surface, content) => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const initialUrl = window.location.href;
  const { getByRole, queryByRole } = render(content);
  const image = getByRole("link", { name: "Image" });
  expect(fireEvent.click(image)).toBe(false);
  expect(fireEvent.click(getByRole("link", { name: "Other" }), { metaKey: true })).toBe(false);
  expect(fireEvent(image, new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }))).toBe(false);
  expect(open.mock.calls).toEqual([
    [new URL(attachment, initialUrl).href, "_blank", "noopener"],
    [new URL("/foo", initialUrl).href, "_blank", "noopener"],
    [new URL(attachment, initialUrl).href, "_blank", "noopener"],
  ]);
  // Mimic the host handling these anchors, without jsdom navigating.
  for (const name of ["Task", "Thread", "Section"]) {
    const link = queryByRole("link", { name });
    if (!link && name === "Section" && _surface === "question") continue;
    expect(link).toBeTruthy();
    link!.addEventListener("click", (event) => {
      expect(event.defaultPrevented).toBe(false);
      event.preventDefault();
    });
    fireEvent.click(link!, { metaKey: name === "Task" });
  }
  expect(open).toHaveBeenCalledTimes(3);
  expect(window.location.href).toBe(initialUrl);
});

it("opens a known image in Work Board and uses a separate window for modified clicks", () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const preview = vi.fn(() => true);
  const { getByRole } = render(
    <AttachmentLinkPreview.Provider value={preview}>
      <LinkedText text={text} />
    </AttachmentLinkPreview.Provider>,
  );
  const image = getByRole("link", { name: "Image" });
  expect(fireEvent.click(image)).toBe(false);
  expect(preview).toHaveBeenCalledExactlyOnceWith("example-image");
  expect(open).not.toHaveBeenCalled();
  expect(fireEvent.click(image, { shiftKey: true })).toBe(false);
  expect(open).toHaveBeenCalledOnce();
  expect(preview).toHaveBeenCalledOnce();
});
